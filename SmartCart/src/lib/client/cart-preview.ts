import type { CartView, UiCartOperation } from '@/lib/client/api';
import { SPLIT_STORE_KEY } from '@/lib/shared/types';
import { formatQuantity } from '@/lib/shopping/quantity-units';

// The cart as it will look after an edit, shown while the server saves it. Prices are never worked
// out here: a total is one the last comparison gave, or the previous one until the new one arrives.

type Item = CartView['items'][number];
type Basket = NonNullable<CartView['basket']>;

const NO_BASKET: Pick<Basket, 'preferencesSatisfied' | 'preferencesPossible' | 'packageCount' | 'isRecommended' | 'parts' | 'lines'> =
  { preferencesSatisfied: 0, preferencesPossible: 0, packageCount: 0, isRecommended: false, parts: [], lines: [] };

function withItems(cart: CartView, items: Item[]): CartView {
  if (!items.length) {
    return {
      ...cart, items, status: 'EMPTY', basket: null, partialBasket: null, basketChoices: null, split: null, stores: [], coverage: null, missingItems: []
    };
  }
  // What the last basket buys for the products that are still on the list.
  const products = new Map(cart.items.map(item => [item.id, item.product]));
  const same = new Set(items.filter(item => products.get(item.id) === item.product).map(item => item.id));
  const withLines = <T extends Pick<Basket, 'lines'>>(basket: T | null) =>
    basket && { ...basket, lines: basket.lines.filter(line => same.has(line.itemId)) };
  return {
    ...cart, items, basket: withLines(cart.basket), partialBasket: withLines(cart.partialBasket),
    status: cart.status === 'EMPTY' ? 'NEEDS_CALCULATION' : cart.status
  };
}

/** A choice needs two alternatives. */
function withoutLoneAlternatives(items: Item[]): Item[] {
  return items.map(item => item.alternativeGroup && items.filter(other => other.alternativeGroup === item.alternativeGroup).length < 2
    ? { ...item, alternativeGroup: null } : item);
}

const removedEntry = (item: Item, position: number): CartView['removedItems'][number] => ({
  itemId: item.id, product: item.product, quantityLabel: item.quantityLabel, removedAt: new Date().toISOString(), item, position
});

function inStore(cart: CartView, storeKey: string | null): CartView {
  const split = cart.split && { ...cart.split, isSelected: storeKey === SPLIT_STORE_KEY };
  const chosen = cart.stores.find(store => storeKey ? store.storeKey === storeKey : store.isRecommended);
  const next: CartView = {
    ...cart, selectedStoreKey: storeKey, selectedStoreUnavailable: false, split, partialBasket: null,
    stores: cart.stores.map(store => ({ ...store, isSelected: store === chosen }))
  };
  if (split?.isSelected) {
    const storeOf = new Map(split.lines.map(line => [line.itemId, line.storeName]));
    return { ...next, status: 'COMPLETE', basket: {
      ...NO_BASKET, ...cart.basket, storeKey: SPLIT_STORE_KEY, storeName: split.storeNames.join(' + '), isSplit: true, totalPriceIls: split.totalPriceIls,
      lines: (cart.basket?.lines ?? []).map(line => ({ ...line, storeName: storeOf.get(line.itemId) ?? line.storeName }))
    } };
  }
  const total = cart.mode === 'cheapest' ? chosen?.cheapestTotalIls : chosen?.preferencesFirstTotalIls;
  if (!chosen || typeof total !== 'number') {
    const { available } = chosen ?? {};
    return { ...next, status: 'NO_COMPLETE_BASKET', basket: null, basketChoices: null, partialBasket: chosen && available ? {
      storeKey: chosen.storeKey, storeName: chosen.storeName, totalPriceIls: available.totalIls,
      lineCount: available.lineCount, listCount: available.lineCount + chosen.missingItems.length, lines: []
    } : null };
  }
  return { ...next, status: 'COMPLETE', basket: {
    ...NO_BASKET, ...cart.basket, storeKey: chosen.storeKey, storeName: chosen.storeName, isSplit: false, totalPriceIls: total
  } };
}

/** One edit; null when only the server knows its result. `before` is the cart that undo goes back to. */
function previewEdit(current: CartView, operation: UiCartOperation, before: CartView | undefined): CartView | null {
  const cart = { ...current, canUndo: true };
  const change = (itemId: string, patch: (item: Item) => Partial<Item>) =>
    withItems(cart, cart.items.map(item => item.id === itemId ? { ...item, ...patch(item) } : item));
  const without = (values: string[], value: string) => values.filter(entry => entry !== value);
  switch (operation.op) {
    case 'remove_item': {
      const position = cart.items.findIndex(item => item.id === operation.itemId);
      if (position === -1) return current;
      const items = withoutLoneAlternatives(cart.items.filter(item => item.id !== operation.itemId));
      return { ...withItems(cart, items), removedItems: [removedEntry(cart.items[position]!, position), ...cart.removedItems] };
    }
    case 'restore_item': {
      const entry = cart.removedItems.find(removed => removed.itemId === operation.itemId);
      if (!entry) return current;
      const position = entry.position ?? cart.items.length;
      return {
        ...withItems(cart, [...cart.items.slice(0, position), entry.item, ...cart.items.slice(position)]),
        removedItems: cart.removedItems.filter(removed => removed !== entry)
      };
    }
    case 'clear':
      return {
        ...withItems(cart, []), selectedStoreKey: null, budget: null,
        removedItems: [...cart.items.map(removedEntry).reverse(), ...cart.removedItems]
      };
    case 'undo': {
      if (!before) return null;
      const restored = new Set(before.items.map(item => item.id));
      return { ...before, revision: cart.revision, removedItems: cart.removedItems.filter(removed => !restored.has(removed.itemId)) };
    }
    case 'set_quantity':
      return change(operation.itemId, () => ({ quantity: operation.quantity, quantityLabel: formatQuantity(operation.quantity) }));
    case 'remove_constraint':
      return change(operation.itemId, item => ({
        requirements: without(item.requirements, operation.value), preferences: without(item.preferences, operation.value)
      }));
    case 'toggle_constraint':
      return change(operation.itemId, item => item.requirements.includes(operation.value)
        ? { requirements: without(item.requirements, operation.value), preferences: [operation.value, ...item.preferences] }
        : { requirements: [...item.requirements, operation.value], preferences: without(item.preferences, operation.value) });
    case 'reset_catalog_product':
      return change(operation.itemId, item => ({ product: item.originalProduct ?? item.product, picked: false, originalProduct: null }));
    case 'set_mode': {
      const choice = cart.basketChoices?.[operation.mode];
      return { ...cart, mode: operation.mode, basket: cart.basket && { ...cart.basket, ...choice } };
    }
    case 'select_store':
      return inStore(cart, operation.storeKey || null);
    case 'set_stores': {
      const compared = new Set(operation.storeKeys);
      const { selectedStoreKey } = cart;
      return {
        ...cart, storeKeys: operation.storeKeys,
        selectedStoreKey: selectedStoreKey && selectedStoreKey !== SPLIT_STORE_KEY && !compared.has(selectedStoreKey) ? null : selectedStoreKey,
        stores: cart.stores.filter(store => compared.has(store.storeKey)),
        split: cart.split?.storeKeys?.every(key => compared.has(key)) ? cart.split : null, coverage: null
      };
    }
    case 'recalculate':
      return current;
    case 'replace_catalog_product':
    case 'mark_product_unavailable':
      return null;
  }
}

/** The cart after these edits. `complete` is false when the result of one of them is not known yet. */
export function previewEdits(cart: CartView, undoSteps: readonly CartView[], operations: readonly UiCartOperation[]): { cart: CartView; complete: boolean } {
  const steps = [...undoSteps];
  let complete = true;
  for (const operation of operations) {
    const next = previewEdit(cart, operation, steps.at(-1));
    if (operation.op === 'undo') steps.pop();
    else steps.push(cart);
    if (next) cart = next;
    else complete = false;
  }
  return { cart, complete };
}

/**
 * A saved cart that has no prices yet, shown with the previous ones until its own arrive. It keeps the
 * previous revision, so everything that belongs to a priced cart changes once, together with the prices.
 */
export function withLastPrices(saved: CartView, shown: CartView, editedItemId?: string): CartView {
  const { items, removedItems, recipePlans, canUndo, mode, budget, selectedStoreKey, storeKeys, itemsVersion } = saved;
  // The stores were not asked for the edited product yet, so it is not known to be missing.
  const stillMissing = (missing: CartView['missingItems']) => missing.filter(entry => entry.itemId === null || entry.itemId !== editedItemId);
  return {
    ...withItems(shown, items), removedItems, recipePlans, canUndo, mode, budget, selectedStoreKey, storeKeys, itemsVersion,
    missingItems: stillMissing(shown.missingItems),
    stores: shown.stores.map(store => store.missingItems.length ? { ...store, missingItems: stillMissing(store.missingItems) } : store)
  };
}
