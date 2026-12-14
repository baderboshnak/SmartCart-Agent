import { optimizeBaskets, optimizeSplitBasket, type Basket, type BasketResult, type SplitBasket } from '@engine/smartcart-basket-optimizer.mjs';
import type { QuantityPriceOptions } from '@engine/smartcart-quantity-price.mjs';
import { SPLIT_STORE_KEY, type Cart, type ShoppingMode } from '@/lib/shared/types';
import type { EnginePlan } from '@/lib/shopping/engine-items';
import { activeStoreKeys, isActiveStore } from '@/lib/catalog/production-stores';

/** Complete single-store baskets in all modes (engine Step 5). */
export function optimizeCart(files: QuantityPriceOptions[], plan: EnginePlan, mode: ShoppingMode, maxPremiumPct: number): BasketResult {
  return optimizeBaskets(files, { mode, maxPremiumPct, request: plan });
}

/** The list bought across stores, kept only when it really uses two or more stores. */
export function optimizeSplit(files: QuantityPriceOptions[], plan: EnginePlan, mode: ShoppingMode, maxPremiumPct: number): SplitBasket | null {
  const split = optimizeSplitBasket(files, { mode, maxPremiumPct, request: plan });
  return split.storeCount >= 2 ? split : null;
}

export function isCalculationFresh(cart: Cart): boolean {
  const calculation = cart.calculation;
  if (!calculation || calculation.itemsVersion !== cart.itemsVersion || !cart.items.length) return false;
  const keys = activeStoreKeys();
  if (!keys) return true;
  return [...calculation.result.storeComparisons, ...(calculation.result.excludedStores ?? [])]
    .every(store => keys.includes(store.storeKey));
}

/** The split basket when it is current, verified and covers the whole list. */
export function availableSplit(cart: Cart): SplitBasket | null {
  const calculation = cart.calculation;
  if (!calculation || calculation.status === 'VERIFICATION_FAILED' || !isCalculationFresh(cart)) return null;
  const split = calculation.split;
  return split && split.complete && !split.overBudget ? split : null;
}

/** The split basket when the customer chose it and it is still available. */
export function selectedSplit(cart: Cart): SplitBasket | null {
  return cart.selectedStoreKey === SPLIT_STORE_KEY ? availableSplit(cart) : null;
}

export function selectableStoreKeys(cart: Cart): string[] {
  const calculation = cart.calculation;
  if (!calculation || calculation.status === 'VERIFICATION_FAILED' || !isCalculationFresh(cart)) return [];
  return [
    ...[...calculation.result.storeComparisons, ...(calculation.result.excludedStores ?? [])].map(store => store.storeKey),
    ...(availableSplit(cart) ? [SPLIT_STORE_KEY] : [])
  ];
}

/**
 * Every store order the customer is shown: one basket, or one part per store when the customer
 * chose to split the list between stores.
 */
export function shownBaskets(cart: Cart): { parts: Basket[]; split: SplitBasket | null; isRecommended: boolean } {
  const split = selectedSplit(cart);
  if (split) return { parts: split.stores, split, isRecommended: false };
  const { basket, isRecommended } = selectBasket(cart);
  return { parts: basket ? [basket] : [], split: null, isRecommended };
}

/**
 * The single-store basket shown to the customer: the recommendation, or the customer's chosen
 * complete store evaluated with the active mode. Null while the customer has the split basket.
 */
export function selectBasket(cart: Cart): { basket: Basket | null; isRecommended: boolean; selectedStoreAvailable: boolean } {
  const calculation = cart.calculation;
  if (selectedSplit(cart)) return { basket: null, isRecommended: false, selectedStoreAvailable: true };
  if (!calculation || calculation.status !== 'COMPLETE' || !isCalculationFresh(cart)) {
    return { basket: null, isRecommended: false, selectedStoreAvailable: false };
  }
  const result = calculation.result;
  const recommended = result.recommendedBasket;
  if (!cart.selectedStoreKey || !isActiveStore(cart.selectedStoreKey) && cart.selectedStoreKey !== SPLIT_STORE_KEY) {
    return { basket: recommended, isRecommended: true, selectedStoreAvailable: true };
  }
  if (cart.selectedStoreKey === SPLIT_STORE_KEY) return { basket: recommended, isRecommended: true, selectedStoreAvailable: false };
  const store = result.storeComparisons.find(entry => entry.storeKey === cart.selectedStoreKey);
  if (!store) return { basket: null, isRecommended: false, selectedStoreAvailable: false };
  let basket: Basket;
  if (calculation.mode === 'cheapest') basket = store.cheapest;
  else if (calculation.mode === 'preferences-first') basket = store.preferencesFirst;
  else {
    const limit = result.balancedMaxPriceIls;
    basket = limit !== null && store.preferencesFirst.totalPriceIls <= limit ? store.preferencesFirst : store.cheapest;
  }
  const isRecommended = Boolean(recommended && recommended.storeKey === basket.storeKey && recommended.totalPriceIls === basket.totalPriceIls);
  return { basket, isRecommended, selectedStoreAvailable: true };
}

export function modeLabel(mode: ShoppingMode): string {
  return mode === 'cheapest' ? 'Cheapest' : mode === 'preferences-first' ? 'Preferences first' : 'Balanced';
}
