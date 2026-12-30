import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Db } from 'mongodb';
import { activeStoreKeys } from '@/lib/catalog/production-stores';
import { getCart } from '@/lib/db/carts.repository';
import { findProductByCode, findProductsByIds, findProductsByStore } from '@/lib/db/products.repository';
import { findStoresByKeys } from '@/lib/db/stores.repository';
import { exploreProducts, MATCH_CANDIDATE_LIMIT, searchItemCandidates } from '@/lib/shopping/search';

const allowed = ['shufersal:7290027600007:002:413', 'rami_levy:7290058140886:001:039'];
const removed = ['carrefour:7290055700007:001:530', 'keshet_teamim:7290785400000:001:016'];

function restoreEnvironment(t: TestContext) {
  const previous = process.env.VERCEL_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previous;
  });
}

test('app searches and saved product lookups are limited to Shufersal and Rami Levy', async t => {
  restoreEnvironment(t);
  for (const environment of ['development', 'preview', 'production']) {
    process.env.VERCEL_ENV = environment;
    assert.deepEqual(activeStoreKeys(), allowed);
  }

  // An excluded store must never become an unfiltered search.
  const noQueries = {} as Db;
  assert.deepEqual(await exploreProducts(noQueries, ['milk'], { storeKeys: removed }), { totalMatched: 0, results: [] });
  assert.equal((await findStoresByKeys(noQueries, removed)).size, 0);
  for (const store of removed) {
    assert.deepEqual(await findProductByCode(noQueries, '123', store), []);
    assert.deepEqual(await findProductsByStore(noQueries, store), []);
  }

  const db = { collection: () => ({
    find(filter: { storeKey: unknown }) {
      assert.deepEqual(filter.storeKey, { $in: allowed });
      return { toArray: async () => [] };
    }
  }) } as unknown as Db;
  await findProductsByIds(db, [...allowed, ...removed].map(key => `${key}:123`));

  const oldCart = {
    items: [{ id: 'milk' }], itemsVersion: 1, selectedStoreKey: removed[0],
    calculation: { itemsVersion: 1, result: { storeComparisons: [], recommendedBasket: { storeKey: removed[0] } } }
  };
  const saved = await getCart({ collection: () => ({ findOne: async () => oldCart }) } as unknown as Db, 'session');
  assert.deepEqual(saved?.items, oldCart.items);
  assert.equal(saved?.selectedStoreKey, null);
  assert.equal(saved?.calculation, null);
});

test('development checks as many products per item as the live site, shared between the stores', async t => {
  restoreEnvironment(t);
  const offers = (storeKey: string, count: number) => Array.from({ length: count }, (_, index) => {
    const [retailer, chainId, subChainId, storeId] = storeKey.split(':');
    return {
      _id: `${storeKey}:${index}`, retailer, chainId, subChainId, storeId, storeKey, productCode: String(index),
      name: `חלב ${index}`, pricing: { listedPriceIls: index + 1 }
    };
  });
  const dbWith = (rows: ReturnType<typeof offers>) => ({ collection: () => ({
    countDocuments: async () => rows.length,
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => rows }) }) })
  }) }) as unknown as Db;
  const item = { product: 'milk', searchTerms: ['חלב'], requirements: [], preferences: [], quantity: { amount: 1, unit: 'l' as const } };
  const search = (rows: ReturnType<typeof offers>) => searchItemCandidates(dbWith(rows), item);
  const perStore = (outcome: Awaited<ReturnType<typeof search>>) => allowed.map(key =>
    outcome.candidates.filter(candidate => candidate._id.startsWith(`${key}:`)).length);

  const many = [...offers(allowed[0]!, 300), ...offers(allowed[1]!, 200)];
  const uneven = [...offers(allowed[0]!, 300), ...offers(allowed[1]!, 30)];
  for (const environment of ['development', 'preview', 'production']) {
    process.env.VERCEL_ENV = environment;
    const balanced = await search(many);
    assert.deepEqual(perStore(balanced), [MATCH_CANDIDATE_LIMIT / 2, MATCH_CANDIDATE_LIMIT / 2], environment);
    assert.equal(balanced.totalMatched, 500);
    assert.equal(balanced.truncated, true);
    // A store with few offers keeps them all, and the other store fills the rest.
    assert.deepEqual(perStore(await search(uneven)), [MATCH_CANDIDATE_LIMIT - 30, 30], environment);
    const few = await search(offers(allowed[0]!, 20));
    assert.equal(few.candidates.length, 20);
    assert.equal(few.truncated, false);
  }

  // Standalone tools still see everything.
  process.env.VERCEL_ENV = 'script';
  assert.equal((await search(many)).candidates.length, 500);
});
