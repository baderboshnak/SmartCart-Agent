import type { Basket, BasketResult } from '@engine/smartcart-basket-optimizer.mjs';
import type { ShoppingMode } from '@/lib/shared/types';

// Stores rarely all have the whole list, and a store that lacks the expensive products looks cheap.
// So each store also gets a price for only the products that all of them have.

/** One thing on the shopping list: an item, or the alternatives the customer would accept for it. */
export interface ListLine {
  itemIndexes: number[];
  product: string;
}

export interface StoreCoverage {
  storeKey: string;
  /** What the store has from the list, chosen for the cart's mode. Null when it has none of it. */
  basket: Basket | null;
  /** What this basket pays for the products every store has. Null when there is nothing to compare. */
  sharedTotalIls: number | null;
}

export interface ListCoverage {
  lines: ListLine[];
  stores: StoreCoverage[];
  /** How many lines every store has. A store with nothing from the list is not counted. */
  sharedCount: number;
  /** Lines that some stores have and others lack. Empty when the stores can be compared as they are. */
  partlyMissing: Array<ListLine & { missingIn: string[] }>;
}

function listLines(result: BasketResult): ListLine[] {
  const lines = new Map<string, ListLine>();
  for (const { itemIndex, product, choiceGroup } of result.requestedItems) {
    const key = choiceGroup ?? `item-${itemIndex}`;
    const line = lines.get(key);
    if (!line) lines.set(key, { itemIndexes: [itemIndex], product });
    else {
      line.itemIndexes.push(itemIndex);
      line.product += ` / ${product}`;
    }
  }
  return [...lines.values()];
}

/** What every compared store has from the list, and what it costs there without the products others lack. */
export function listCoverage(result: BasketResult, mode: ShoppingMode): ListCoverage {
  const lines = listLines(result);
  const inMode = (store: { cheapest: Basket; preferencesFirst: Basket }) => mode === 'cheapest' ? store.cheapest : store.preferencesFirst;
  const stores = [
    ...result.storeComparisons.map(store => ({ storeKey: store.storeKey, basket: inMode(store) as Basket | null })),
    ...(result.excludedStores ?? []).map(store => ({ storeKey: store.storeKey, basket: store.available ? inMode(store.available) : null }))
  ];
  const sold = stores.filter(store => store.basket).map(({ storeKey, basket }) => {
    const bought = new Set(basket!.items.map(line => line.itemIndex));
    return { storeKey, has: (line: ListLine) => line.itemIndexes.some(index => bought.has(index)) };
  });
  const partlyMissing = lines.flatMap(line => {
    const missingIn = sold.filter(store => !store.has(line)).map(store => store.storeKey);
    return missingIn.length && missingIn.length < sold.length ? [{ ...line, missingIn }] : [];
  });
  const shared = lines.filter(line => sold.length && sold.every(store => store.has(line)));
  const sharedIndexes = new Set(shared.flatMap(line => line.itemIndexes));
  return {
    lines,
    stores: stores.map(({ storeKey, basket }) => ({
      storeKey, basket,
      // Every line is already the store's best for the mode, so leaving lines out needs no new calculation.
      sharedTotalIls: basket && shared.length && partlyMissing.length
        ? basket.items.reduce((sum, line) => sum + (sharedIndexes.has(line.itemIndex) ? line.costCents : 0), 0) / 100
        : null
    })),
    sharedCount: shared.length,
    partlyMissing
  };
}
