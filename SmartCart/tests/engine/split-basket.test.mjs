import assert from 'node:assert/strict';
import test from 'node:test';
import { optimizeBaskets, optimizeSplitBasket } from '../../engine/smartcart-basket-optimizer.mjs';
import { createItemContext } from '../../engine/smartcart-pipeline-context.mjs';
import { buildQuantityPriceOptions } from '../../engine/smartcart-quantity-price.mjs';

/** offers[itemIndex] = [{ store, cents, preferences? }] — one unit package per offer. */
function files(offers, { preferences = [], budgetIls, choiceGroups = [] } = {}) {
  const plan = {
    userRequest: 'split test',
    ...(budgetIls === undefined ? {} : { budgetIls }),
    items: offers.map((_, index) => ({
      product: `item ${index}`, searchTerms: ['מזון'], requirements: [], preferences,
      quantity: { amount: 1, unit: 'units' },
      ...(choiceGroups[index] ? { choiceGroup: choiceGroups[index] } : {})
    }))
  };
  return plan.items.map((item, index) => buildQuantityPriceOptions({
    item,
    context: createItemContext(plan, index),
    matches: offers[index].map(({ store, cents, preferences: met = [] }, offerIndex) => ({
      product: {
        _id: `${index}-${store}-${offerIndex}`, name: item.product, productCode: `${index}${offerIndex}`,
        retailer: store === 'A' ? 'shufersal' : 'rami_levy', chainId: '1', subChainId: '1', storeId: store,
        package: { quantity: 1, unit: 'units', isWeighted: false },
        pricing: { listedPriceIls: cents / 100 }
      },
      identityStatus: 'MATCH', requirementChecks: [], preferencesMet: met
    }))
  }));
}

test('split basket completes a list that no single store can', () => {
  const input = files([
    [{ store: 'A', cents: 500 }],
    [{ store: 'A', cents: 900 }, { store: 'B', cents: 400 }],
    [{ store: 'B', cents: 300 }]
  ]);
  assert.equal(optimizeBaskets(input, { mode: 'cheapest' }).recommendedBasket, null);
  const split = optimizeSplitBasket(input, { mode: 'cheapest' });
  assert.equal(split.complete, true);
  assert.equal(split.storeCount, 2);
  assert.equal(split.totalPriceIls, 12);
  const parts = split.stores.map(store => [store.storeId, store.items.map(line => line.itemIndex), store.totalPriceIls]);
  assert.deepEqual(parts.sort((a, b) => a[0].localeCompare(b[0])), [
    ['A', [0], 5],
    ['B', [1, 2], 7]
  ]);
});

test('split basket reports items no store sells', () => {
  const split = optimizeSplitBasket(files([[{ store: 'A', cents: 100 }], []]), { mode: 'cheapest' });
  assert.equal(split.complete, false);
  assert.deepEqual(split.missingItems.map(item => item.itemIndex), [1]);
  assert.equal(split.totalPriceIls, 1);
});

test('split basket modes: cheapest, preferences-first and per-item balanced premium', () => {
  const offers = [[{ store: 'A', cents: 1000 }, { store: 'B', cents: 1100, preferences: ['Organic'] }]];
  const options = { preferences: ['Organic'] };
  assert.equal(optimizeSplitBasket(files(offers, options), { mode: 'cheapest' }).stores[0].storeId, 'A');
  assert.equal(optimizeSplitBasket(files(offers, options), { mode: 'preferences-first' }).stores[0].storeId, 'B');
  assert.equal(optimizeSplitBasket(files(offers, options), { mode: 'balanced', maxPremiumPct: 15 }).stores[0].storeId, 'B');
  assert.equal(optimizeSplitBasket(files(offers, options), { mode: 'balanced', maxPremiumPct: 5 }).stores[0].storeId, 'A');
});

test('split basket buys exactly one alternative of a choice group', () => {
  const split = optimizeSplitBasket(files([
    [{ store: 'A', cents: 800 }],
    [{ store: 'B', cents: 300 }]
  ], { choiceGroups: ['choice-0', 'choice-0'] }), { mode: 'cheapest' });
  assert.equal(split.complete, true);
  assert.deepEqual(split.stores.flatMap(store => store.items.map(line => line.itemIndex)), [1]);
});

test('split basket flags a budget overrun', () => {
  const split = optimizeSplitBasket(files([[{ store: 'A', cents: 500 }], [{ store: 'B', cents: 600 }]], { budgetIls: 10 }), { mode: 'cheapest' });
  assert.equal(split.overBudget, true);
});
