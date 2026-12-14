import type { Db } from 'mongodb';
import { productIdentityConflict } from '@engine/smartcart-requirement-evidence.mjs';
import { collections } from '@/lib/db/mongodb';
import { newId, SESSION_TTL_MS } from '@/lib/db/sessions.repository';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/shared/errors';
import { DEFAULT_MAX_PREMIUM_PCT, type Cart, type CartSnapshot, type RemovedCartItem } from '@/lib/shared/types';

/** How many earlier carts undo can go back through, and how many removed products are listed. */
export const CART_HISTORY_LIMIT = 15;
export const REMOVED_ITEMS_LIMIT = 20;

function emptyCart(sessionId: string, now: Date): Cart {
  return {
    _id: newId('cart'),
    sessionId,
    revision: 0,
    itemsVersion: 0,
    mode: 'balanced',
    maxPremiumPct: DEFAULT_MAX_PREMIUM_PCT,
    budget: null,
    items: [],
    recipePlans: [],
    selectedStoreKey: null,
    calculation: null,
    createdAt: now,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS)
  };
}

async function checkCatalogAvailability(db: Db, cart: Cart): Promise<Cart> {
  const calculation = cart.calculation;
  if (!calculation || calculation.itemsVersion !== cart.itemsVersion) return cart;
  const baskets = [...calculation.result.storeComparisons.flatMap(store => [store.cheapest, store.preferencesFirst]),
    ...(calculation.split?.stores ?? [])];
  const items = new Map(cart.items.map(item => [item.id, item]));
  const lines = baskets.flatMap(basket => basket.items);
  if (lines.some(line => line.products.some(product =>
    productIdentityConflict(items.get(calculation.itemIds[line.itemIndex]!), { name: product.productName })))) {
    return { ...cart, calculation: null };
  }
  const ids = [...new Set(lines.flatMap(line => line.products.map(product => product.productId)))];
  if (!ids.length) return cart;
  const inactive = await collections.products(db).findOne({ _id: { $in: ids }, 'catalog.inactive': true }, { projection: { _id: 1 } });
  return inactive ? { ...cart, calculation: null } : cart;
}

export async function getCart(db: Db, sessionId: string): Promise<Cart | null> {
  const cart = await collections.carts(db).findOne({ sessionId });
  return cart && checkCatalogAvailability(db, cart);
}

/** Idempotently create the session's single cart. */
export async function getOrCreateCart(db: Db, sessionId: string): Promise<Cart> {
  const { _id, ...fields } = emptyCart(sessionId, new Date());
  const cart = await collections.carts(db).findOneAndUpdate(
    { sessionId },
    { $setOnInsert: { _id, ...fields } },
    { upsert: true, returnDocument: 'after' }
  );
  if (!cart) throw new NotFoundError('The cart could not be created.');
  return checkCatalogAvailability(db, cart);
}

type MutableCartFields = Pick<Cart,
  'items' | 'itemsVersion' | 'mode' | 'maxPremiumPct' | 'budget' | 'recipePlans' | 'selectedStoreKey' | 'calculation'>;

function snapshotOf(cart: MutableCartFields, at: Date, group?: string): CartSnapshot {
  const { calculation: _calculation, ...fields } = cart;
  return { ...fields, at, ...(group ? { group } : {}) };
}

/** What the customer chose: everything but the prices, which only follow from it. */
const contentKey = (cart: MutableCartFields) => JSON.stringify(snapshotOf(cart, new Date(0)));

/** Products the change took out join the removed list; products that came back leave it. */
function nextRemovedItems(previous: Cart, items: Cart['items'], at: Date): RemovedCartItem[] {
  const kept = new Set(items.map(item => item.id));
  const removed = previous.items.filter(item => !kept.has(item.id)).map(item => ({ item, removedAt: at }));
  const removedIds = new Set(removed.map(entry => entry.item.id));
  return [...(previous.removedItems ?? []).filter(entry => !kept.has(entry.item.id) && !removedIds.has(entry.item.id)), ...removed]
    .slice(-REMOVED_ITEMS_LIMIT);
}

/**
 * Optimistic concurrency: the write succeeds only if the stored revision still equals
 * expectedRevision. Every successful write increments the revision.
 * A change to what the cart holds (not just its prices) keeps the previous cart for undo, once per
 * `group` (a chat request can save several times; undo takes the whole request back).
 */
export async function saveCart(db: Db, sessionId: string, expectedRevision: number, fields: MutableCartFields, options: { group?: string } = {}): Promise<Cart> {
  const now = new Date();
  const previous = await collections.carts(db).findOne({ sessionId, revision: expectedRevision });
  if (!previous) throw new ConflictError();
  const changed = contentKey(mutableFields(previous)) !== contentKey(fields);
  const history = previous.history ?? [];
  const sameGroup = Boolean(options.group) && history.at(-1)?.group === options.group;
  const nextHistory = changed && !sameGroup
    ? [...history, snapshotOf(mutableFields(previous), now, options.group)].slice(-CART_HISTORY_LIMIT)
    : history;
  const updated = await collections.carts(db).findOneAndUpdate(
    { sessionId, revision: expectedRevision },
    {
      $set: {
        ...fields,
        ...(changed ? { history: nextHistory, removedItems: nextRemovedItems(previous, fields.items, now) } : {}),
        updatedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS)
      },
      $inc: { revision: 1 }
    },
    { returnDocument: 'after' }
  );
  if (!updated) throw new ConflictError();
  return updated;
}

/** Put the cart back as it was before its last change. Prices are recalculated afterwards. */
export async function undoCart(db: Db, sessionId: string, expectedRevision: number): Promise<Cart> {
  const current = await collections.carts(db).findOne({ sessionId, revision: expectedRevision });
  if (!current) throw new ConflictError();
  const snapshot = current.history?.at(-1);
  if (!snapshot) throw new ValidationError('There is nothing to undo.');
  const { at: _at, group: _group, ...fields } = snapshot;
  const restored = new Set(fields.items.map(item => item.id));
  const now = new Date();
  const updated = await collections.carts(db).findOneAndUpdate(
    { sessionId, revision: expectedRevision },
    {
      $set: {
        ...fields,
        // A new version, so no older calculation can look current.
        itemsVersion: current.itemsVersion + 1,
        calculation: null,
        history: current.history!.slice(0, -1),
        removedItems: (current.removedItems ?? []).filter(entry => !restored.has(entry.item.id)),
        updatedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS)
      },
      $inc: { revision: 1 }
    },
    { returnDocument: 'after' }
  );
  if (!updated) throw new ConflictError();
  return updated;
}

/** Put a removed product back into the cart, as it was. */
export async function restoreRemovedItem(db: Db, sessionId: string, expectedRevision: number, itemId: string): Promise<Cart> {
  const current = await collections.carts(db).findOne({ sessionId, revision: expectedRevision });
  if (!current) throw new ConflictError();
  const entry = current.removedItems?.find(removed => removed.item.id === itemId);
  if (!entry) throw new ValidationError('That product is no longer in the removed list.');
  if (current.items.some(item => item.id === itemId)) throw new ValidationError('That product is already in the cart.');
  const { origin } = entry.item;
  // A recipe line whose plan is gone comes back as a plain product.
  const keepsPlan = origin.type !== 'RECIPE' || current.recipePlans.some(plan => plan.id === origin.recipePlanId);
  const item = keepsPlan ? entry.item : { ...entry.item, origin: { type: 'DIRECT' as const } };
  return saveCart(db, sessionId, expectedRevision, {
    ...mutableFields(current), items: [...current.items, item], itemsVersion: current.itemsVersion + 1, calculation: null
  });
}

export function mutableFields(cart: Cart): MutableCartFields {
  const { items, itemsVersion, mode, maxPremiumPct, budget, recipePlans, selectedStoreKey, calculation } = cart;
  return { items, itemsVersion, mode, maxPremiumPct, budget, recipePlans, selectedStoreKey, calculation };
}
