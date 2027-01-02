import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CartView } from '@/lib/shopping/cart-view';
import { compareSplitDelivery } from '@/lib/shopping/split-delivery';

const split: NonNullable<CartView['split']> = {
  totalPriceIls: 75, storeKeys: ['shufersal:a', 'rami_levy:b'], storeNames: ['Shufersal', 'Rami Levy'], isSelected: false,
  savingIls: 25, preferencesSatisfied: 0, preferencesPossible: 0, lines: []
};
const stores: CartView['stores'] = [{
  storeKey: 'shufersal:a', storeName: 'Shufersal', complete: true, pricesFrom: null, cheapestTotalIls: 100, preferencesFirstTotalIls: 100,
  preferencesFirstSatisfied: 0, preferencesPossible: 0, isRecommended: true, isSelected: false, missingItems: [], available: null, sharedTotalIls: null, note: null
}];
const fees = { shufersal: { amountIls: 35.9, sourceUrl: '' }, rami_levy: { amountIls: 35.9, sourceUrl: '' } };

test('two delivery fees can make a cheaper merchandise split cost more overall', () => {
  assert.deepEqual(compareSplitDelivery(split, stores, fees), {
    hasSingle: true, deliveryIls: 71.8, splitTotalIls: 146.8, singleTotalIls: 135.9, savingsIls: -10.9
  });
  assert.equal(compareSplitDelivery(split, [], fees).savingsIls, null);
  assert.equal(compareSplitDelivery(split, stores, { ...fees, rami_levy: { amountIls: null, sourceUrl: '' } }).splitTotalIls, null);
});
