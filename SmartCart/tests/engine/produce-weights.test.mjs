import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuantityPriceOptions } from '../../engine/smartcart-quantity-price.mjs';
import { optimizeBaskets } from '../../engine/smartcart-basket-optimizer.mjs';
import { isLooseProduce, typicalUnitGrams } from '../../engine/smartcart-produce-weights.mjs';

const product = (id, name, pkg, price) => ({
  _id: id, name, retailer: 'rami_levy', chainId: '7290058140886', subChainId: '001', storeId: '039',
  package: pkg, pricing: { listedPriceIls: price }
});
const perKg = (id, name, price) => product(id, name, { quantity: 1, unit: 'kg', isWeighted: true }, price);
const priced = (item, products) => buildQuantityPriceOptions({
  item: { searchTerms: [], requirements: [], preferences: [], ...item }, matches: products.map(p => ({ product: p }))
});

test('knows loose produce and the typical weight of one piece', () => {
  assert.equal(typicalUnitGrams({ product: 'בצל' }), 150);
  assert.equal(typicalUnitGrams({ product: 'פלפל אדום' }), 180);
  assert.equal(typicalUnitGrams({ product: 'עגבניות שרי' }), 15);
  assert.equal(typicalUnitGrams({ product: 'תפוחי אדמה' }), 200);
  assert.equal(isLooseProduce({ product: 'בצל ירוק' }), true, 'known produce without a reliable piece weight');
  assert.equal(typicalUnitGrams({ product: 'בצל ירוק' }), null);
  for (const name of ['שומשום', 'פלפל שחור', 'מוצרלה', 'popcorn']) assert.equal(isLooseProduce({ product: name }), false, name);
});

test('"2 onions" of produce sold per kg is priced at the typical weight of two pieces', () => {
  const file = priced({ product: 'בצל', quantity: { amount: 2, unit: 'units' } }, [perKg('onion', 'בצל יבש', 5)]);
  const option = file.stores[0].options[0];
  assert.equal(option.type, 'WEIGHTED');
  assert.equal(option.quantityToPurchase.normalizedAmount, 300);
  assert.equal(option.totalPriceIls, 1.5);
  assert.deepEqual(option.estimatedFromUnits, { units: 2, gramsPerUnit: 150 });
});

test('a basket with produce sold only by weight is complete, with an estimated weighed line', () => {
  const onion = priced({ product: 'בצל', quantity: { amount: 2, unit: 'units' } }, [perKg('onion', 'בצל יבש', 5)]);
  const tomatoes = priced({ product: 'עגבניות', quantity: { amount: 1, unit: 'kg' } }, [perKg('tomato', 'עגבניה', 6.9)]);
  const result = optimizeBaskets([onion, tomatoes]);
  assert.equal(result.noCompleteBasket, false);
  assert.equal(result.recommendedBasket.totalPriceIls, 8.4);
  const [onionLine, tomatoLine] = result.recommendedBasket.items;
  assert.equal(onionLine.estimatedWeight, true);
  assert.deepEqual(onionLine.products[0].package, { quantity: 300, unit: 'g', isWeighted: true });
  assert.deepEqual(onionLine.products[0].priceReference, { quantity: 1, unit: 'kg', isWeighted: true });
  assert.equal(onionLine.products[0].listedUnitPriceIls, 5);
  assert.equal(tomatoLine.products[0].package.quantity, 1000);
  assert.deepEqual(result.weightedEstimatesExcluded, []);
});

test('loose and packed produce compete on price', () => {
  const box = product('box', 'עגבניות ארוזות 1 ק"ג', { quantity: 1, unit: 'kg', isWeighted: false }, 9);
  const cheapLoose = priced({ product: 'עגבניות', quantity: { amount: 1, unit: 'kg' } }, [perKg('loose', 'עגבניה', 4), box]);
  assert.equal(optimizeBaskets([cheapLoose]).recommendedBasket.items[0].products[0].productId, 'loose');
  const dearLoose = priced({ product: 'עגבניות', quantity: { amount: 1, unit: 'kg' } }, [perKg('loose', 'עגבניה', 12), box]);
  const line = optimizeBaskets([dearLoose]).recommendedBasket.items[0];
  assert.equal(line.products[0].productId, 'box');
  assert.equal(line.estimatedWeight, undefined);
});

test('"3 tomatoes" is three pieces by weight, not three packs of cherry tomatoes', () => {
  const file = priced({ product: 'עגבניות', quantity: { amount: 3, unit: 'units' } }, [
    perKg('loose', 'עגבניה', 6.9), product('cherry', 'עגבניות שרי ארוז', { quantity: 1, unit: 'unit', isWeighted: false }, 8)
  ]);
  const line = optimizeBaskets([file]).recommendedBasket.items[0];
  assert.equal(line.products[0].productId, 'loose');
  assert.equal(line.products[0].package.quantity, 360);
});

test('produce counted in containers is not guessed from a piece weight', () => {
  const file = priced({ product: 'בצל', quantity: { amount: 1, unit: 'pack' } }, [perKg('onion', 'בצל יבש', 5)]);
  assert.equal(file.optionCount, 0);
  assert.equal(optimizeBaskets([file]).noCompleteBasket, true);
});
