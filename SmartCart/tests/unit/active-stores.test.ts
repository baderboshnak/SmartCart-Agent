import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Db } from 'mongodb';
import type { EngineItem } from '@engine/engine-types.mjs';
import { activeStoreKeys, comparedStoreKeys } from '@/lib/catalog/production-stores';
import { getCart } from '@/lib/db/carts.repository';
import { findProductByCode, findProductsByIds, findProductsByStore } from '@/lib/db/products.repository';
import { findStoresByKeys } from '@/lib/db/stores.repository';
import { CANDIDATES_PER_STORE, exploreProducts, searchItemCandidates } from '@/lib/shopping/search';

const offered = [
  'shufersal:7290027600007:002:413', 'rami_levy:7290058140886:001:039', 'carrefour:7290055700007:001:530',
  'keshet_teamim:7290785400000:001:116', 'victory:7290696200003:001:097', 'tiv_taam:7290873255550:000:502',
  'mahsanei_hashuk:7290661400001:003:097', 'politzer:7291059100008:001:001', 'het_cohen:7290455000004:001:035',
  'quik:7290055700007:001:520'
];
const defaults = offered.slice(0, 2);
const notOffered = ['super_sapir:7290058156016:002:034', 'bitan:7290055700007:001:903'];

function restoreEnvironment(t: TestContext) {
  const previous = process.env.VERCEL_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previous;
  });
}

test('app searches and saved product lookups are limited to the ten offered stores', async t => {
  restoreEnvironment(t);
  for (const environment of ['development', 'preview', 'production']) {
    process.env.VERCEL_ENV = environment;
    assert.deepEqual(activeStoreKeys(), offered);
  }

  // An excluded store must never become an unfiltered search.
  const noQueries = {} as Db;
  assert.deepEqual(await exploreProducts(noQueries, ['milk'], { storeKeys: notOffered }), { totalMatched: 0, results: [] });
  assert.equal((await findStoresByKeys(noQueries, notOffered)).size, 0);
  for (const store of notOffered) {
    assert.deepEqual(await findProductByCode(noQueries, '123', store), []);
    assert.deepEqual(await findProductsByStore(noQueries, store), []);
  }

  const db = { collection: () => ({
    find(filter: { storeKey: unknown }) {
      assert.deepEqual(filter.storeKey, { $in: offered });
      return { toArray: async () => [] };
    }
  }) } as unknown as Db;
  await findProductsByIds(db, [...offered, ...notOffered].map(key => `${key}:123`));

  const oldCart = {
    items: [{ id: 'milk' }], itemsVersion: 1, selectedStoreKey: notOffered[0],
    calculation: { itemsVersion: 1, result: { storeComparisons: [], recommendedBasket: { storeKey: notOffered[0] } } }
  };
  const saved = await getCart({ collection: () => ({ findOne: async () => oldCart }) } as unknown as Db, 'session');
  assert.deepEqual(saved?.items, oldCart.items);
  assert.equal(saved?.selectedStoreKey, null);
  assert.equal(saved?.calculation, null);
});

test('a cart is compared in the stores the customer chose, or in the first two', t => {
  restoreEnvironment(t);
  process.env.VERCEL_ENV = 'production';
  assert.deepEqual(comparedStoreKeys({}), defaults);
  assert.deepEqual(comparedStoreKeys({ storeKeys: [offered[4]!, offered[8]!] }), [offered[4], offered[8]]);
  assert.deepEqual(comparedStoreKeys({ storeKeys: [offered[4]!, notOffered[0]!] }), [offered[4]], 'a store no longer offered is left out');
  assert.deepEqual(comparedStoreKeys({ storeKeys: notOffered }), defaults);
  assert.equal(comparedStoreKeys({ storeKeys: offered })?.length, 4);
  process.env.VERCEL_ENV = 'script';
  assert.equal(comparedStoreKeys({}), undefined, 'standalone tools compare the whole catalog');
});

const offers = (storeKey: string, count: number, name: (index: number) => string, price = (index: number) => index + 1) =>
  Array.from({ length: count }, (_, index) => {
    const [retailer, chainId, subChainId, storeId] = storeKey.split(':');
    return {
      _id: `${storeKey}:${index}`, retailer, chainId, subChainId, storeId, storeKey, productCode: String(index),
      name: name(index), package: { quantity: 1, unit: 'l', isWeighted: false }, pricing: { listedPriceIls: price(index) }
    };
  });
const search = (rows: ReturnType<typeof offers>, item: Partial<EngineItem> = {}) => searchItemCandidates(
  { collection: () => ({ find: () => ({ limit: () => ({ toArray: async () => rows }) }) }) } as unknown as Db,
  { product: 'milk', searchTerms: ['חלב'], requirements: [], preferences: [], quantity: { amount: 1, unit: 'l' }, ...item });
const perStore = (outcome: Awaited<ReturnType<typeof search>>) => defaults.map(key =>
  outcome.candidates.filter(candidate => candidate._id.startsWith(`${key}:`)).length);

test('each store has its own number of products to check, the same in development as on the live site', async t => {
  restoreEnvironment(t);
  const uneven = [...offers(defaults[0]!, 300, index => `חלב תנובה ${index}`), ...offers(defaults[1]!, 30, index => `חלב טרה ${index}`)];
  for (const environment of ['development', 'preview', 'production']) {
    process.env.VERCEL_ENV = environment;
    const outcome = await search(uneven);
    assert.deepEqual(perStore(outcome), [CANDIDATES_PER_STORE, 30], environment);
    assert.equal(outcome.totalMatched, 330);
    assert.equal(outcome.truncated, true);
    assert.equal((await search(uneven.slice(-30))).truncated, false);
  }
});

test('a product equal to one checked for another store is never left out', async () => {
  // What is cheapest in one store is the most expensive in the other.
  const equal = [...offers(defaults[0]!, 100, index => `חלב ${index}`), ...offers(defaults[1]!, 100, index => `חלב ${index}`, index => 100 - index)];
  assert.deepEqual(perStore(await search(equal)), [100, 100]);
});

test('only products that prove what the customer insists on are checked', async () => {
  const rows = [...offers(defaults[0]!, 60, index => `חלב ${index % 2 ? 3 : 1}% מס ${index}`), ...offers(defaults[1]!, 60, index => `חלב מס ${index}`)];
  const proven = await search(rows, { requirements: ['3%'] });
  assert.deepEqual(perStore(proven), [30, 0]);
  assert.ok(proven.candidates.every(record => record.name.includes('3%')));
  // With no proof anywhere, a few of the closest are checked, so they can be named to the customer.
  const none = await search(rows, { requirements: ['5%'] });
  assert.equal(none.candidates.length, 24);
  // Chocolate milk is never "milk", so Gemini is not asked about it.
  assert.deepEqual(perStore(await search(offers(defaults[0]!, 5, index => `משקה חלב בטעם שוקו ${index}`))), [0, 0]);
});
