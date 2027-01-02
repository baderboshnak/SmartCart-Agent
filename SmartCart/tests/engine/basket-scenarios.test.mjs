import assert from 'node:assert/strict';
import test from 'node:test';
import { optimizeBaskets } from '../../engine/smartcart-basket-optimizer.mjs';
import { createItemContext } from '../../engine/smartcart-pipeline-context.mjs';
import { buildQuantityPriceOptions } from '../../engine/smartcart-quantity-price.mjs';
import { searchCatalog } from '../../engine/smartcart-search.mjs';

test('Hebrew search finds the same product with or without points and direction markers', () => {
  const catalog = [
    { _id: 'regular', name: 'חלב 3%' },
    { _id: 'points', name: 'חָלָב 1%' },
    { _id: 'direction', name: 'חל\u200fב 2%' },
    { _id: 'other', name: 'לחם' }
  ];
  for (const term of ['חלב', 'חָלָב', 'חל\u200fב']) {
    const result = searchCatalog(catalog, { searchTerms: [term] });
    assert.deepEqual(result.results.map(product => product._id), ['regular', 'points', 'direction']);
  }
});

const preferenceNames = ['Local', 'Organic'];
const stores = ['101', '202'];

function scenarioFiles(targets, catalog) {
  const plan = { userRequest: 'A count of two grocery items', items: targets.map((amount, index) => ({
    product: `grocery ${index}`, searchTerms: ['מזון'], requirements: [],
    preferences: preferenceNames, quantity: { amount, unit: 'units' }
  })) };
  return plan.items.map((item, index) => {
    const matches = catalog[index].flatMap((offers, storeIndex) =>
      offers.map(({ size, cents, preferences }, offerIndex) => ({
        product: {
          _id: `${index}-${storeIndex}-${offerIndex}`, name: item.product,
          retailer: 'market', chainId: '1', subChainId: '1', storeId: stores[storeIndex],
          package: { quantity: size, unit: 'units', isWeighted: false },
          pricing: { listedPriceIls: cents / 100 }
        },
        identityStatus: 'MATCH', requirementChecks: [], preferencesMet: preferences
      })));
    return buildQuantityPriceOptions({ item, context: createItemContext(plan, index), matches });
  });
}

/** One product per item: enough packages of each offer on its own, never a mix of offers. */
function enumeratePurchases(offers, target) {
  return offers.map(({ size, cents, preferences }) => {
    let cost = 0;
    for (let amount = 0; amount < target; amount += size) cost += cents;
    return { cost, score: preferences.length };
  });
}

function referenceBaskets(targets, catalog) {
  return stores.flatMap((_, storeIndex) => {
    let combinations = [{ cost: 0, score: 0 }];
    for (const [index, target] of targets.entries()) {
      const purchases = enumeratePurchases(catalog[index][storeIndex], target);
      combinations = combinations.flatMap(basket => purchases.map(purchase => ({
        cost: basket.cost + purchase.cost, score: basket.score + purchase.score
      })));
    }
    return combinations;
  });
}

const cheapestFirst = (a, b) => a.cost - b.cost || b.score - a.score;
const preferencesFirst = (a, b) => b.score - a.score || a.cost - b.cost;
const outcome = basket => basket && ({
  cost: Math.round(basket.totalPriceIls * 100),
  score: basket.preferencesSatisfied
});

test('basket modes agree with exhaustive single-product purchases across 80 reproducible scenarios', () => {
  let seed = 908318;
  function random(maximum) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / (2 ** 32) * maximum);
  }
  for (let scenario = 0; scenario < 80; scenario++) {
    const targets = [1 + random(4), 1 + random(4)];
    const catalog = targets.map((_, itemIndex) => stores.map((_, storeIndex) => {
      if (scenario % 8 === 0 && storeIndex !== itemIndex) return [];
      return Array.from({ length: 3 }, () => ({
        size: 1 + random(4), cents: 150 + random(351),
        preferences: preferenceNames.filter(() => random(2) === 1)
      }));
    }));
    const files = scenarioFiles(targets, catalog);
    const reference = referenceBaskets(targets, catalog);
    const cheapest = [...reference].sort(cheapestFirst)[0] ?? null;
    const preferred = [...reference].sort(preferencesFirst)[0] ?? null;
    for (const [mode, expected] of [[undefined, cheapest], ['cheapest', cheapest], ['preferences-first', preferred]]) {
      const result = optimizeBaskets(files, { mode });
      const message = `scenario ${scenario}, mode ${mode ?? 'default'}`;
      assert.deepEqual(outcome(result.cheapestCompleteBasket), cheapest, message);
      assert.deepEqual(outcome(result.preferencesFirstBasket), preferred, message);
      assert.deepEqual(outcome(result.recommendedBasket), expected, message);
      assert.equal(result.noCompleteBasket, cheapest === null, message);
    }
  }
});

test('the default is the cheapest basket: a preference wins only a price tie, and balanced mode is gone', () => {
  const targets = [1];
  const cheap = { size: 1, cents: 1000, preferences: [] };
  const preferred = { size: 1, cents: 1000, preferences: ['Local'] };
  const equal = scenarioFiles(targets, [[[cheap], [preferred]]]);
  const over = scenarioFiles(targets, [[[cheap], [{ ...preferred, cents: 1001 }]]]);
  assert.equal(optimizeBaskets(equal).recommendedBasket.storeId, '202');
  assert.equal(optimizeBaskets(over).recommendedBasket.storeId, '101');
  assert.equal(optimizeBaskets(over, { mode: 'preferences-first' }).recommendedBasket.storeId, '202');
  assert.throws(() => optimizeBaskets(over, { mode: 'balanced' }), /Mode must be cheapest or preferences-first/u);
});

test('a store without every item still reports the best basket of what it has', () => {
  const offer = (cents, preferences = []) => ({ size: 1, cents, preferences });
  const files = scenarioFiles([1, 1, 1], [
    [[offer(500), offer(700, ['Local'])], [offer(600)]],
    [[offer(300)], [offer(200)]],
    [[], [offer(900)]]
  ]);
  const { storeComparisons, excludedStores, cheapestCompleteBasket } = optimizeBaskets(files);
  assert.deepEqual(storeComparisons.map(store => store.storeId), ['202']);
  assert.equal(cheapestCompleteBasket.totalPriceIls, 17, 'a cheaper incomplete store is never the best basket');
  const [{ available, missingItems }] = excludedStores;
  assert.deepEqual(missingItems.map(item => item.itemIndex), [2]);
  assert.deepEqual([available.cheapest.totalPriceIls, available.preferencesFirst.totalPriceIls], [8, 10]);
  assert.deepEqual(available.cheapest.items.map(line => line.itemIndex), [0, 1]);
});

test('a compared store that sells nothing from the list is reported, with everything missing', () => {
  const files = scenarioFiles([1], [[[{ size: 1, cents: 500, preferences: [] }], []]]);
  const empty = 'other:1:1:303';
  const { excludedStores, storeComparisons } = optimizeBaskets(files, { storeKeys: ['market:1:1:101', empty] });
  assert.equal(storeComparisons.length, 1);
  assert.deepEqual(excludedStores.map(store => [store.storeKey, store.retailer, store.missingItems.length, 'available' in store]), [[empty, 'other', 1, false]]);
});
