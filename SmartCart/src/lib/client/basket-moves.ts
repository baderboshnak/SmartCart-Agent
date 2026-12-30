import { useMemo, useSyncExternalStore } from 'react';

// What SmartCart last moved to each retailer from this browser. A website cannot read the cart on the
// retailer's site, so this is how SmartCart knows to ask whether to add to that cart or replace it.
// One retailer cart is shared by all its branches and by successive SmartCart baskets.

export interface MovedProduct {
  productId: string;
  packageCount: number;
  name: string;
}

const movedEvent = 'smartcart:basket-link-opened';
const movedInMemory = new Map<string, string>();
const historyKey = (retailer: string) => `smartcart:basket-link-opened:${retailer}`;
const barcodeOf = (productId: string) => (productId.split(':').at(-1) ?? productId).replace(/^0+/u, '');

/** The products of a remembered move, or null before the first one. Older entries did not list products. */
export function parseMove(saved: string | null): MovedProduct[] | null {
  if (!saved) return null;
  try {
    const products: unknown = JSON.parse(saved);
    if (!Array.isArray(products)) return [];
    return products.filter((entry): entry is MovedProduct => typeof entry?.productId === 'string' &&
      typeof entry.name === 'string' && Number.isSafeInteger(entry.packageCount) && entry.packageCount > 0);
  } catch {
    return [];
  }
}

/** Products from the last move that the basket no longer has. The basket's own quantities always win. */
export function movedBefore(last: MovedProduct[] | null, basket: MovedProduct[]): MovedProduct[] {
  const current = new Set(basket.map(product => barcodeOf(product.productId)));
  return (last ?? []).filter(product => !current.has(barcodeOf(product.productId)));
}

const countsOf = (products: MovedProduct[]) => {
  const counts = new Map<string, MovedProduct>();
  for (const product of products) {
    const code = barcodeOf(product.productId);
    counts.set(code, { ...product, packageCount: product.packageCount + (counts.get(code)?.packageCount ?? 0) });
  }
  return counts;
};

/** A change the customer makes in the store's own cart. `to` is 0 for a product that left the basket. */
export interface ChangeByHand {
  productId: string;
  name: string;
  from: number;
  to: number;
}

/**
 * What only the customer can change at a store whose link skips the products that are already in its cart:
 * products that left the basket since the last move, and other quantities. New products come with the link.
 */
export function changesByHand(last: MovedProduct[] | null, basket: MovedProduct[]): ChangeByHand[] {
  const wanted = countsOf(basket);
  return [...countsOf(last ?? [])].flatMap(([code, { productId, name, packageCount: from }]) => {
    const to = wanted.get(code)?.packageCount ?? 0;
    return to === from ? [] : [{ productId, name, from, to }];
  });
}

function read(retailer: string): string | null {
  try {
    return window.localStorage.getItem(historyKey(retailer));
  } catch {
    return movedInMemory.get(retailer) ?? null;
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener(movedEvent, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(movedEvent, onChange);
    window.removeEventListener('storage', onChange);
  };
}

export function rememberMove(retailer: string, products: MovedProduct[]) {
  const saved = JSON.stringify(products);
  try {
    window.localStorage.setItem(historyKey(retailer), saved);
  } catch {
    movedInMemory.set(retailer, saved);
  }
  window.dispatchEvent(new Event(movedEvent));
}

/** After a purchase the retailer's cart is empty again, so the next move has nothing to ask about. */
export function forgetMove(retailer: string) {
  movedInMemory.delete(retailer);
  try {
    window.localStorage.removeItem(historyKey(retailer));
  } catch { /* Only the copy in memory was used. */ }
  window.dispatchEvent(new Event(movedEvent));
}

export function useLastMove(retailer: string): MovedProduct[] | null {
  const saved = useSyncExternalStore(subscribe, () => read(retailer), () => null);
  return useMemo(() => parseMove(saved), [saved]);
}
