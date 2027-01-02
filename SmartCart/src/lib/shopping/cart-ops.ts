import type { ValidatedPlanItem } from '@engine/smartcart-request-plan.mjs';
import { activeStoreKeys, MAX_COMPARED_STORES } from '@/lib/catalog/production-stores';
import { storeNameOf } from '@/lib/catalog/normalize';
import { newId } from '@/lib/db/sessions.repository';
import { ValidationError } from '@/lib/shared/errors';
import { SPLIT_STORE_KEY, type Budget, type Cart, type CartItem, type ConstraintEvidence, type Quantity, type RecipePlan, type ShoppingMode } from '@/lib/shared/types';
import { formatQuantity } from '@/lib/shopping/quantity-units';
import type { NewItemFields } from '@/lib/shopping/request-items';

export { formatQuantity };

export const MAX_CART_ITEMS = 40;

export type CartOperation =
  | { op: 'add_items'; items: Array<ValidatedPlanItem & { catalogProductCode?: string }>; messageId?: string }
  | {
      op: 'add_recipe';
      plan: Pick<RecipePlan, 'dish' | 'servings' | 'servingsSource' | 'requestText' | 'notes' | 'meals' | 'toppingPollId' | 'moveIn'>;
      updatePlanId?: string;
      ingredients: Array<NewItemFields & { name: string; optional: boolean; note?: string; mealUses?: string[]; servingGroup?: CartItem['servingGroup'] }>;
    }
  | { op: 'resize_plan'; planId: string; servings: number; quantities: Array<{ itemId: string; quantity: Quantity }> }
  | { op: 'remove_items'; itemIds: string[] }
  | { op: 'set_quantity'; itemId: string; quantity: Quantity }
  | {
      op: 'replace_catalog_product';
      itemId: string;
      product: string;
      catalogProductCode: string;
      quantity?: Quantity;
      /** The line's requirements after the choice (ones the product does not prove are dropped). */
      requirements?: string[];
      constraintEvidence?: ConstraintEvidence[];
    }
  | { op: 'reset_catalog_product'; itemId: string }
  | { op: 'mark_product_unavailable'; itemId: string; productId: string }
  | { op: 'set_constraints'; itemId: string; requirements: string[]; preferences: string[]; constraintEvidence: ConstraintEvidence[] }
  | { op: 'set_search_terms'; itemId: string; searchTerms: string[] }
  | { op: 'set_mode'; mode: ShoppingMode }
  | { op: 'set_budget'; budget: Budget | null }
  | { op: 'select_store'; storeKey: string | null }
  /** The stores to compare the cart in. */
  | { op: 'set_stores'; storeKeys: string[] }
  | { op: 'clear' };

export function describeItem(item: Pick<CartItem, 'product' | 'quantity' | 'requirements' | 'preferences'>): string {
  const parts = [`${item.product} (${formatQuantity(item.quantity)})`];
  if (item.requirements.length) parts.push(`required: ${item.requirements.join(', ')}`);
  if (item.preferences.length) parts.push(`preferred: ${item.preferences.join(', ')}`);
  return parts.join('; ');
}

function findItem(cart: Cart, itemId: string): CartItem {
  const item = cart.items.find(entry => entry.id === itemId);
  if (!item) throw new ValidationError(`No cart item has id ${itemId}. Call getCurrentCart for current item ids.`);
  return item;
}

/** The stores a customer asked to compare, in the order they are offered. */
function storeChoice(storeKeys: readonly string[]): string[] {
  const offered = activeStoreKeys();
  const wanted = [...new Set(storeKeys)];
  const unknown = wanted.filter(key => offered && !offered.includes(key));
  if (unknown.length) throw new ValidationError(`SmartCart does not offer this store: ${unknown.join(', ')}.`);
  if (!wanted.length || wanted.length > MAX_COMPARED_STORES) throw new ValidationError(`Choose between 1 and ${MAX_COMPARED_STORES} stores to compare.`);
  return offered ? offered.filter(key => wanted.includes(key)) : wanted;
}

/** Drop choice groups that no longer have two alternatives. */
function normalizeGroups(items: CartItem[]): CartItem[] {
  const sizes = new Map<string, number>();
  for (const item of items) if (item.choiceGroup) sizes.set(item.choiceGroup, (sizes.get(item.choiceGroup) ?? 0) + 1);
  return items.map(item => {
    if (!item.choiceGroup || (sizes.get(item.choiceGroup) ?? 0) >= 2) return item;
    const { choiceGroup: _removed, ...rest } = item;
    return rest;
  });
}

/**
 * Apply validated operations to a copy of the cart. Any change that can alter the
 * basket increments itemsVersion, which marks the stored calculation as stale.
 */
export function applyCartOperations(cart: Cart, operations: CartOperation[], now = new Date()): {
  cart: Cart;
  changes: string[];
  calculationAffected: boolean;
  addedItemIds: string[];
} {
  let next: Cart = { ...cart, items: [...cart.items], recipePlans: [...cart.recipePlans] };
  const changes: string[] = [];
  const addedItemIds: string[] = [];
  let calculationAffected = false;

  const replaceItem = (itemId: string, patch: Partial<CartItem>) => {
    findItem(next, itemId);
    next.items = next.items.map(item => (item.id === itemId ? { ...item, ...patch } : item));
  };

  for (const operation of operations) {
    switch (operation.op) {
      case 'add_items': {
        const groups = new Map<string, string>();
        for (const validated of operation.items) {
          const choiceGroup = validated.choiceGroup
            ? (groups.get(validated.choiceGroup) ?? groups.set(validated.choiceGroup, newId('grp')).get(validated.choiceGroup))
            : undefined;
          const item: CartItem = {
            id: newId('itm'),
            product: validated.product,
            ...(validated.catalogProductCode ? { catalogProductCode: validated.catalogProductCode } : {}),
            searchTerms: validated.searchTerms,
            requirements: validated.requirements,
            preferences: validated.preferences,
            constraintEvidence: validated.constraintEvidence,
            quantity: validated.quantity,
            sourceText: validated.sourceText,
            ...(choiceGroup ? { choiceGroup } : {}),
            origin: { type: 'DIRECT', ...(operation.messageId ? { messageId: operation.messageId } : {}) },
            addedAt: now
          };
          next.items.push(item);
          addedItemIds.push(item.id);
          changes.push(`Added ${describeItem(item)}${choiceGroup ? ' as an alternative' : ''}.`);
        }
        calculationAffected = true;
        break;
      }
      case 'add_recipe': {
        const previous = operation.updatePlanId ? next.recipePlans.find(plan => plan.id === operation.updatePlanId && plan.moveIn) : undefined;
        if (operation.updatePlanId && !previous) throw new ValidationError('The move-in plan is no longer in the cart.');
        const recipePlanId = previous?.id ?? newId('rcp');
        const previousIngredients = new Map(previous?.ingredients.map(ingredient => [ingredient.name, ingredient]));
        const recipe: RecipePlan = {
          id: recipePlanId,
          ...operation.plan,
          ingredients: [],
          createdAt: previous?.createdAt ?? now
        };
        for (const ingredient of operation.ingredients) {
          const prior = previousIngredients.get(ingredient.name);
          if (prior) {
            recipe.ingredients.push(prior);
            continue;
          }
          let itemId: string | undefined;
          if (!ingredient.optional) {
            const item: CartItem = {
              id: newId('itm'),
              product: ingredient.product,
              ...(ingredient.catalogProductCode ? { catalogProductCode: ingredient.catalogProductCode } : {}),
              searchTerms: ingredient.searchTerms,
              requirements: ingredient.requirements,
              preferences: ingredient.preferences,
              constraintEvidence: ingredient.constraintEvidence,
              quantity: ingredient.quantity,
              ...(ingredient.mealUses?.length ? { mealUses: ingredient.mealUses } : {}),
              ...(ingredient.servingGroup ? { servingGroup: ingredient.servingGroup } : {}),
              origin: { type: 'RECIPE', recipePlanId, dish: operation.plan.dish, ...(operation.plan.moveIn ? { moveIn: true } : {}) },
              addedAt: now
            };
            next.items.push(item);
            addedItemIds.push(item.id);
            itemId = item.id;
          }
          recipe.ingredients.push({
            name: ingredient.name, quantity: ingredient.quantity, optional: ingredient.optional,
            ...(ingredient.note ? { note: ingredient.note } : {}), ...(itemId ? { itemId } : {})
          });
        }
        if (previous) {
          const plannedIds = new Set(recipe.ingredients.map(item => item.itemId));
          const removed = next.items.filter(item => item.origin.type === 'RECIPE' && item.origin.recipePlanId === recipePlanId && !plannedIds.has(item.id));
          next.items = next.items.filter(item => !removed.includes(item));
          next.recipePlans = next.recipePlans.map(plan => plan.id === previous.id ? recipe : plan);
          changes.push(`Updated ${recipe.dish}. ${removed.map(item => `Removed ${item.product}.`).join(' ')}`.trim());
        } else {
          next.recipePlans.push(recipe);
          const optional = recipe.ingredients.filter(entry => entry.optional).map(entry => entry.name);
          changes.push(`Added ${recipe.ingredients.length - optional.length} ingredients for ${recipe.dish} (${recipe.servings} servings${recipe.servingsSource === 'ASSUMED' ? ', assumed' : ''}).` +
            (optional.length ? ` Optional, not added: ${optional.join(', ')}.` : ''));
        }
        calculationAffected = true;
        break;
      }
      case 'resize_plan': {
        const plan = next.recipePlans.find(entry => entry.id === operation.planId);
        if (!plan || plan.moveIn) throw new ValidationError(`No meal plan has id ${operation.planId}. Call getCurrentCart for current plan ids.`);
        const items = next.items.filter(item => item.origin.type === 'RECIPE' && item.origin.recipePlanId === plan.id);
        if (!items.length) throw new ValidationError('This shopping plan has no current cart items to resize.');
        const quantities = new Map(operation.quantities.map(entry => [entry.itemId, entry.quantity]));
        if (quantities.size !== operation.quantities.length) throw new ValidationError('Provide each cart item id only once.');
        if (quantities.size !== items.length || items.some(item => !quantities.has(item.id))) {
          throw new ValidationError('Provide quantities for exactly the current cart item ids belonging to this shopping plan.');
        }
        next.items = next.items.map(item => {
          const quantity = quantities.get(item.id);
          return quantity ? { ...item, quantity } : item;
        });
        const { notes, ...previousPlan } = plan;
        const resized: RecipePlan = {
          ...previousPlan,
          servings: operation.servings,
          servingsSource: 'EXPLICIT',
          ...(operation.servings === plan.servings && notes !== undefined ? { notes } : {}),
          ingredients: plan.ingredients.map(ingredient => {
            const quantity = ingredient.itemId ? quantities.get(ingredient.itemId) : undefined;
            return quantity ? { ...ingredient, quantity } : ingredient;
          })
        };
        next.recipePlans = next.recipePlans.map(entry => entry.id === plan.id ? resized : entry);
        changes.push(`Updated ${plan.dish} from ${plan.servings} to ${operation.servings} servings.`);
        calculationAffected = true;
        break;
      }
      case 'remove_items': {
        const removed = operation.itemIds.map(id => findItem(next, id));
        const ids = new Set(operation.itemIds);
        next.items = normalizeGroups(next.items.filter(item => !ids.has(item.id)));
        next.recipePlans = next.recipePlans.map(plan => ({
          ...plan,
          ingredients: plan.ingredients.map(ingredient => {
            if (!ingredient.itemId || !ids.has(ingredient.itemId)) return ingredient;
            const { itemId: _removed, ...rest } = ingredient;
            return rest;
          })
        }));
        for (const item of removed) changes.push(`Removed ${item.product}.`);
        calculationAffected = true;
        break;
      }
      case 'replace_catalog_product': {
        const item = findItem(next, operation.itemId);
        const requirements = operation.requirements ?? item.requirements;
        const constraintEvidence = operation.constraintEvidence ?? item.constraintEvidence;
        const dropped = item.requirements.filter(value => !requirements.includes(value));
        replaceItem(operation.itemId, {
          product: operation.product,
          catalogProductCode: operation.catalogProductCode,
          ...(operation.quantity ? { quantity: operation.quantity } : {}),
          requirements,
          constraintEvidence,
          original: item.original ?? {
            product: item.product, requirements: item.requirements, preferences: item.preferences, constraintEvidence: item.constraintEvidence
          }
        });
        changes.push(`Selected ${operation.product} instead of ${item.original?.product ?? item.product}${dropped.length ? ` (no longer required: ${dropped.join(', ')})` : ''}.`);
        calculationAffected = true;
        break;
      }
      case 'mark_product_unavailable': {
        const item = findItem(next, operation.itemId);
        const unavailable = item.unavailableProductIds ?? [];
        if (unavailable.includes(operation.productId)) break;
        replaceItem(item.id, { unavailableProductIds: [...unavailable, operation.productId].slice(-40) });
        calculationAffected = true;
        changes.push(`Marked an offer for ${item.product} unavailable.`);
        break;
      }
      case 'reset_catalog_product': {
        const item = findItem(next, operation.itemId);
        if (!item.catalogProductCode) throw new ValidationError(`${item.product} has no picked product to undo.`);
        const { catalogProductCode: _code, original, ...rest } = item;
        const restored: CartItem = original ? { ...rest, ...original } : rest;
        next.items = next.items.map(entry => (entry.id === item.id ? restored : entry));
        changes.push(`SmartCart chooses the product for ${restored.product} again.`);
        calculationAffected = true;
        break;
      }
      case 'set_quantity': {
        const item = findItem(next, operation.itemId);
        replaceItem(operation.itemId, { quantity: operation.quantity });
        changes.push(`Changed ${item.product} from ${formatQuantity(item.quantity)} to ${formatQuantity(operation.quantity)}.`);
        calculationAffected = true;
        break;
      }
      case 'set_constraints': {
        const item = findItem(next, operation.itemId);
        replaceItem(operation.itemId, {
          requirements: operation.requirements,
          preferences: operation.preferences,
          constraintEvidence: operation.constraintEvidence
        });
        changes.push(`Updated ${item.product}: required [${operation.requirements.join(', ') || 'none'}], preferred [${operation.preferences.join(', ') || 'none'}].`);
        calculationAffected = true;
        break;
      }
      case 'set_search_terms': {
        const item = findItem(next, operation.itemId);
        replaceItem(operation.itemId, { searchTerms: operation.searchTerms });
        changes.push(`Search terms for ${item.product}: ${operation.searchTerms.join(', ')}.`);
        calculationAffected = true;
        break;
      }
      case 'set_mode': {
        next = { ...next, mode: operation.mode };
        changes.push(`Shopping mode: ${operation.mode}.`);
        calculationAffected = true;
        break;
      }
      case 'set_budget': {
        next = { ...next, budget: operation.budget };
        changes.push(operation.budget ? `Budget: ${operation.budget.exclusive ? 'under' : 'at most'} ₪${operation.budget.amountIls}.` : 'Budget removed.');
        calculationAffected = true;
        break;
      }
      case 'select_store': {
        next = { ...next, selectedStoreKey: operation.storeKey };
        changes.push(operation.storeKey ? `Selected store ${operation.storeKey}.` : 'Showing the recommended store.');
        break;
      }
      case 'set_stores': {
        const storeKeys = storeChoice(operation.storeKeys);
        const { selectedStoreKey } = next;
        const keepsSelection = !selectedStoreKey || selectedStoreKey === SPLIT_STORE_KEY || storeKeys.includes(selectedStoreKey);
        next = { ...next, storeKeys, selectedStoreKey: keepsSelection ? selectedStoreKey : null };
        changes.push(`Comparing ${storeKeys.map(storeNameOf).join(', ')}.`);
        calculationAffected = true;
        break;
      }
      case 'clear': {
        next = { ...next, items: [], recipePlans: [], selectedStoreKey: null, budget: null };
        changes.push('Cleared the cart.');
        calculationAffected = true;
        break;
      }
    }
  }
  if (next.items.length > MAX_CART_ITEMS) throw new ValidationError(`A cart can hold at most ${MAX_CART_ITEMS} items.`);
  if (calculationAffected) next = { ...next, itemsVersion: cart.itemsVersion + 1 };
  if (!next.items.length) next = { ...next, calculation: null };
  return { cart: next, changes, calculationAffected, addedItemIds };
}
