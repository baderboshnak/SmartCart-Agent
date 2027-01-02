import type { Db } from 'mongodb';
import { z } from 'zod';
import type { CallModel } from '@engine/smartcart-matcher.mjs';
import { isKnownBrand } from '@engine/smartcart-requirement-evidence.mjs';
import { MAX_COMPARED_STORES } from '@/lib/catalog/production-stores';
import { getOrCreateCart, mutableFields, restoreRemovedItem, saveCart, undoCart } from '@/lib/db/carts.repository';
import { archiveCart } from '@/lib/db/shopping-memory.repository';
import { ConflictError, errorMessage, toPublicError, ValidationError } from '@/lib/shared/errors';
import { BASKET_CHOICE_MODES, type Cart, type ConstraintEvidence } from '@/lib/shared/types';
import { QuantitySchema } from '@/lib/agent/schemas';
import type { TerminalTrace } from '@/lib/server/terminal-trace';
import { calculationForMode } from '@/lib/shopping/basket-mode';
import { applyCartOperations, type CartOperation } from '@/lib/shopping/cart-ops';
import { selectableStoreKeys, shownBaskets } from '@/lib/shopping/optimizer';
import { CartPipeline } from '@/lib/shopping/pipeline';
import { substituteChoice } from '@/lib/shopping/substitutions';
import { validateQuantity } from '@/lib/shopping/request-items';

const itemId = z.string().trim().min(1).max(64);

/** Direct customer edits from the cart UI. */
export const UiCartOperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('remove_item'), itemId }),
  z.object({ op: z.literal('set_quantity'), itemId, quantity: QuantitySchema }),
  z.object({ op: z.literal('replace_catalog_product'), itemId, productId: z.string().trim().min(1).max(180) }),
  z.object({ op: z.literal('reset_catalog_product'), itemId }),
  z.object({ op: z.literal('mark_product_unavailable'), itemId, productId: z.string().trim().min(1).max(180) }),
  z.object({ op: z.literal('set_mode'), mode: z.enum(BASKET_CHOICE_MODES) }),
  z.object({ op: z.literal('select_store'), storeKey: z.string().trim().max(120).nullable() }),
  /** The stores the customer wants to compare. */
  z.object({ op: z.literal('set_stores'), storeKeys: z.array(z.string().trim().min(1).max(120)).min(1).max(MAX_COMPARED_STORES) }),
  z.object({ op: z.literal('remove_constraint'), itemId, value: z.string().trim().min(1).max(60) }),
  z.object({ op: z.literal('toggle_constraint'), itemId, value: z.string().trim().min(1).max(60) }),
  z.object({ op: z.literal('recalculate') }),
  z.object({ op: z.literal('clear') }),
  /** Put the cart back as it was before its last change. */
  z.object({ op: z.literal('undo') }),
  /** Put a removed product back. */
  z.object({ op: z.literal('restore_item'), itemId })
]);

export const UiCartPatchSchema = z.object({
  expectedRevision: z.number().int().min(0),
  operation: UiCartOperationSchema,
  /** Answer as soon as the change is saved. The app then asks for the prices with "recalculate". */
  deferPrices: z.literal(true).optional()
});

export type UiCartOperation = z.infer<typeof UiCartOperationSchema>;

function constraintsUpdate(cart: Cart, id: string, edit: (entries: ConstraintEvidence[]) => ConstraintEvidence[]): CartOperation {
  const item = cart.items.find(entry => entry.id === id);
  if (!item) throw new ValidationError('That item is no longer in the cart.');
  const evidence = edit(item.constraintEvidence);
  return {
    op: 'set_constraints',
    itemId: id,
    requirements: evidence.filter(entry => entry.type === 'REQUIREMENT').map(entry => entry.value),
    preferences: evidence.filter(entry => entry.type === 'PREFERENCE').map(entry => entry.value),
    constraintEvidence: evidence
  };
}

async function toOperations(db: Db, cart: Cart, operation: UiCartOperation): Promise<CartOperation[]> {
  switch (operation.op) {
    case 'remove_item':
      return [{ op: 'remove_items', itemIds: [operation.itemId] }];
    case 'set_quantity':
      return [{ op: 'set_quantity', itemId: operation.itemId, quantity: validateQuantity(operation.quantity) }];
    case 'replace_catalog_product': {
      const choice = await substituteChoice(db, cart, operation.itemId, operation.productId);
      return [{
        op: 'replace_catalog_product', itemId: operation.itemId, product: choice.product.name, catalogProductCode: choice.product.productCode,
        requirements: choice.requirements, constraintEvidence: choice.constraintEvidence
      }];
    }
    case 'reset_catalog_product':
      return [{ op: 'reset_catalog_product', itemId: operation.itemId }];
    case 'mark_product_unavailable': {
      const index = cart.calculation?.itemIds.indexOf(operation.itemId) ?? -1;
      const inBasket = shownBaskets(cart).parts.some(part => part.items.some(line => line.itemIndex === index &&
        line.products.some(product => product.productId === operation.productId)));
      if (!inBasket) throw new ValidationError('That offer is no longer in the current basket.');
      return [operation];
    }
    case 'set_mode':
      return [{ op: 'set_mode', mode: operation.mode }];
    case 'select_store': {
      if (operation.storeKey && !selectableStoreKeys(cart).includes(operation.storeKey)) {
        throw new ValidationError('That store is unavailable in the current comparison.');
      }
      return [{ op: 'select_store', storeKey: operation.storeKey || null }];
    }
    case 'set_stores':
      return [operation];
    case 'remove_constraint':
      return [constraintsUpdate(cart, operation.itemId, entries => {
        const next = entries.filter(entry => entry.value !== operation.value);
        if (next.length === entries.length) throw new ValidationError('That requirement or preference is not on the item.');
        return next;
      })];
    case 'toggle_constraint':
      return [constraintsUpdate(cart, operation.itemId, entries => {
        if (!entries.some(entry => entry.value === operation.value)) throw new ValidationError('That requirement or preference is not on the item.');
        return entries.map(entry => entry.value !== operation.value ? entry : {
          ...entry,
          type: entry.type === 'REQUIREMENT' ? 'PREFERENCE' : 'REQUIREMENT',
          kind: isKnownBrand(entry.value) ? 'BRAND' : entry.kind
        });
      })];
    case 'recalculate':
    case 'undo':
    case 'restore_item':
      return [];
    case 'clear':
      return [{ op: 'clear' }];
  }
}

/**
 * Apply one UI edit with optimistic concurrency, then recalculate and verify the
 * cart on the server, unless the request defers the prices. A failed recalculation
 * leaves the edit saved and reports why.
 */
export async function applyUiCartEdit(db: Db, sessionId: string, input: z.infer<typeof UiCartPatchSchema>, deps: {
  matcher: { callModel: CallModel | null; model: string };
  ownerId?: string;
  signal?: AbortSignal;
  trace?: TerminalTrace;
}): Promise<{ cart: Cart; recalculationError: string | null }> {
  const { trace } = deps;
  const cart = await getOrCreateCart(db, sessionId);
  trace?.('cart.loaded', { revision: cart.revision, itemCount: cart.items.length });
  if (cart.revision !== input.expectedRevision) throw new ConflictError();
  const operations = await toOperations(db, cart, input.operation);
  let saved = cart;
  let needsCalculation = input.operation.op === 'recalculate';
  if (input.operation.op === 'undo' || input.operation.op === 'restore_item') {
    trace?.('edit.saving');
    saved = input.operation.op === 'undo'
      ? await undoCart(db, sessionId, cart.revision, cart)
      : await restoreRemovedItem(db, sessionId, cart.revision, input.operation.itemId, cart);
    trace?.('edit.saved', { revision: saved.revision, itemCount: saved.items.length });
    needsCalculation = true;
  } else if (operations.length) {
    const { cart: next, calculationAffected } = applyCartOperations(cart, operations);
    if (input.operation.op === 'clear') await archiveCart(db, deps.ownerId ?? sessionId, cart);
    const switched = input.operation.op === 'set_mode' ? await calculationForMode(db, cart, next) : null;
    if (switched) trace?.('mode.switched', { mode: next.mode, status: switched.status });
    trace?.('edit.saving');
    saved = await saveCart(db, sessionId, cart.revision, mutableFields(switched ? { ...next, calculation: switched } : next), { loaded: cart });
    trace?.('edit.saved', { revision: saved.revision, itemCount: saved.items.length });
    needsCalculation = calculationAffected && !switched;
  }
  if (!needsCalculation || !saved.items.length) {
    trace?.('recalculation.skipped', { reason: saved.items.length ? 'unchanged' : 'empty_cart' });
    return { cart: saved, recalculationError: null };
  }
  if (input.deferPrices && input.operation.op !== 'recalculate') {
    trace?.('recalculation.skipped', { reason: 'deferred' });
    return { cart: saved, recalculationError: null };
  }
  try {
    trace?.('recalculation.started', { itemCount: saved.items.length });
    const pipeline = new CartPipeline({ db, matcher: deps.matcher, signal: deps.signal, trace });
    const calculation = await pipeline.calculate(saved);
    trace?.('recalculation.saving', {
      status: calculation.status,
      verified: calculation.verification.passed,
      durationMs: calculation.durationMs
    });
    saved = await saveCart(db, sessionId, saved.revision, { ...mutableFields(saved), calculation }, { loaded: saved });
    trace?.('recalculation.saved', { revision: saved.revision });
    return { cart: saved, recalculationError: null };
  } catch (error) {
    if (error instanceof ConflictError) {
      trace?.('recalculation.conflict', { attemptedRevision: saved.revision }, 'warn');
      return { cart: await getOrCreateCart(db, sessionId), recalculationError: null };
    }
    // The app cancels prices that a newer edit has made out of date.
    if (deps.signal?.aborted) trace?.('recalculation.cancelled', { revision: saved.revision });
    else trace?.('recalculation.failed', { code: toPublicError(error).code, revision: saved.revision }, 'error');
    return { cart: saved, recalculationError: errorMessage(error) };
  }
}
