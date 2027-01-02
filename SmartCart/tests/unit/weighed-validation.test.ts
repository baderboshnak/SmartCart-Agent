import assert from 'node:assert/strict';
import { test } from 'node:test';
import { optimizeBaskets } from '@engine/smartcart-basket-optimizer.mjs';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import { buildQuantityPriceOptions } from '@engine/smartcart-quantity-price.mjs';
import { verifyBasketResult } from '@/lib/shopping/validation';

const record = (id: string, name: string, price: number) => ({
  _id: id, productCode: id, name, retailer: 'rami_levy', chainId: '7290058140886', subChainId: '001', storeId: '039',
  package: { quantity: 1, unit: 'kg', isWeighted: true }, pricing: { listedPriceIls: price }
}) as unknown as CatalogRecord;
const item = (product: string, amount: number, unit: string): EngineItem =>
  ({ product, searchTerms: [product], requirements: [], preferences: [], quantity: { amount, unit } }) as unknown as EngineItem;

function basket(items: EngineItem[], records: CatalogRecord[]) {
  const files = items.map((entry, index) => buildQuantityPriceOptions({
    item: entry, matches: [{ product: records[index], identityStatus: 'MATCH', requirementChecks: [], preferencesMet: [] }]
  } as never));
  const result = optimizeBaskets(files as never);
  const products = new Map(records.map(entry => [String((entry as unknown as { _id: string })._id), entry]));
  const verify = (candidate = result) => verifyBasketResult({ result: candidate, items, products, mode: 'cheapest', budget: null });
  return { result, verify };
}

test('independent verification accepts a weighed produce line priced from the catalog', () => {
  const { result, verify } = basket([item('בצל', 2, 'units'), item('עגבניות', 1, 'kg')],
    [record('onion', 'בצל יבש', 5), record('tomato', 'עגבניה', 6.9)]);
  assert.equal(result.recommendedBasket?.totalPriceIls, 8.4);
  assert.deepEqual(verify().failures, []);
});

test('independent verification rejects a tampered weighed price or weight', () => {
  const { result, verify } = basket([item('בצל', 2, 'units')], [record('onion', 'בצל יבש', 5)]);
  const cheaper = structuredClone(result);
  const line = cheaper.recommendedBasket!.items[0]!;
  line.products[0]!.linePriceIls = 1;
  assert.match(verify(cheaper).failures.join('\n'), /estimated weighed price/u);

  const lighter = structuredClone(result);
  lighter.recommendedBasket!.items[0]!.products[0]!.package.quantity = 100;
  assert.match(verify(lighter).failures.join('\n'), /weighed amount/u);
});

test('what an incomplete store charges for the products it has is verified too', () => {
  const { result, verify } = basket([item('בצל', 2, 'units'), item('עגבניות', 1, 'kg')], [record('onion', 'בצל יבש', 5)]);
  const { available } = result.excludedStores[0]!;
  assert.equal(result.recommendedBasket, null);
  assert.equal(available?.cheapest.items.length, 1);
  assert.deepEqual(verify().failures, []);

  const cheaper = structuredClone(result);
  cheaper.excludedStores[0]!.available!.cheapest.items[0]!.products[0]!.linePriceIls = 1;
  assert.match(verify(cheaper).failures.join('\n'), /estimated weighed price/u);

  // The store may not hide a product it lacks.
  const silent = structuredClone(result);
  silent.excludedStores[0]!.missingItems = [];
  assert.ok(verify(silent).failures.length > 0);
});

test('weighed goods that are not loose produce never pass verification', () => {
  const { result } = basket([item('בצל', 2, 'units')], [record('onion', 'בצל יבש', 5)]);
  const cheese = item('גבינה צהובה', 2, 'units');
  const failures = verifyBasketResult({
    result: { ...result, recommendedBasket: { ...result.recommendedBasket!, items: [{ ...result.recommendedBasket!.items[0]!, item: 'גבינה צהובה' }] } },
    items: [cheese], products: new Map([['onion', record('onion', 'בצל יבש', 5)]]), mode: 'cheapest', budget: null
  }).failures;
  assert.match(failures.join('\n'), /unverified weighted offer/u);
});
