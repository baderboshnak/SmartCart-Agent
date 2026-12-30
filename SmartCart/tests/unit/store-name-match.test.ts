import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import type { Db } from 'mongodb';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import type { MatchResults } from '@engine/smartcart-matcher.mjs';
import { setStoreSearchForTests, type StoreSearchHit } from '@/lib/catalog/supplier-search';
import { engineItemCore } from '@/lib/shopping/engine-items';
import { closestProductNames, isNamedOnline, withStoreNameMatches } from '@/lib/shopping/store-name-match';
import { cartItem, catalogFixture, STORES } from '../helpers/fixtures';

const PURE_CLEAN: StoreSearchHit = { code: 'P_190853', name: 'נייר טואלט פיור קלין', brand: 'לילי', size: '30 גלילים' };
const PRICE_LIST_CODE = '7290000190853';
const REQUEST = 'נייר טואלט פיור קלין';

const template = catalogFixture.find(record => record.retailer === 'shufersal')!;
const product = (productCode: string, name: string): CatalogRecord =>
  ({ ...template, _id: `${STORES.shufersal}:${productCode}`, productCode, name, package: { quantity: 1, unit: 'unit', isWeighted: false } }) as CatalogRecord;
const pureClean = product(PRICE_LIST_CODE, 'נייר טואלט לילי פיור30גל');
const pastel = product('7290000187938', 'נייר טואלט לילי פסטל32גל');
const mult = product('7290000262031', 'נייר טואלט מולט 32 גליל');

const catalog = (records: CatalogRecord[]) => ({
  collection: () => ({ find: (filter: { storeKey: string; productCode: { $in: string[] } }) => ({
    toArray: async () => records.filter(record => record._id.startsWith(filter.storeKey) && filter.productCode.$in.includes(record.productCode))
  }) })
}) as unknown as Db;

const item = (fields: Partial<Parameters<typeof cartItem>[0]> = {}): EngineItem =>
  engineItemCore(cartItem({ product: REQUEST, searchTerms: ['נייר טואלט'], quantity: { amount: 1, unit: 'pack' }, ...fields }));
const allRejected = (request: EngineItem, records: CatalogRecord[]): MatchResults => ({
  item: request, totalCandidates: records.length, matches: [], uncertain: [],
  rejected: records.map(record => ({ product: record, reason: 'a different, related product', preferencesMet: [], identityStatus: 'NO_MATCH', requirementChecks: [] }))
});

describe('a website name is the requested name', () => {
  test('the brand and the pack size may be left out of either name', () => {
    for (const request of [REQUEST, 'נייר טואלט לילי פיור קלין', 'נייר טואלט פיור קלין 30 גלילים', 'נייר  טואלט, פיור קלין']) {
      assert.equal(isNamedOnline(request, PURE_CLEAN), true, request);
    }
  });

  test('another size, brand, product or word order is not the same name', () => {
    for (const request of ['נייר טואלט פיור קלין 18 גלילים', 'נייר טואלט מולט פיור קלין', 'נייר טואלט', 'נייר טואלט פיור', 'מגבות נייר פיור קלין']) {
      assert.equal(isNamedOnline(request, PURE_CLEAN), false, request);
    }
    assert.equal(isNamedOnline('חלב שוקולד', { code: '1', name: 'שוקולד חלב' }), false);
    assert.equal(isNamedOnline('חלב', { code: '1', name: 'חלב', brand: 'תנובה' }), false, 'one word names a kind of product');
    assert.equal(isNamedOnline(REQUEST, { code: '1' }), false);
  });
});

describe('store website names correct the matcher', () => {
  after(() => setStoreSearchForTests(null));
  const search = (hits: StoreSearchHit[]) => setStoreSearchForTests(async retailer => retailer === 'shufersal' ? hits : []);

  test('Pure Clean is accepted although the price list calls it "לילי פיור30גל" and the matcher rejected it', async () => {
    search([PURE_CLEAN, { code: 'P_187938', name: 'נייר טואלט לילי פסטל', brand: 'לילי' }]);
    const request = item();
    const { results, added } = await withStoreNameMatches(catalog([pureClean, pastel, mult]), request, allRejected(request, [pureClean, pastel, mult]), [STORES.shufersal, STORES.ramiLevy]);
    assert.deepEqual(added.map(record => record._id), [pureClean._id]);
    assert.deepEqual(results.matches.map(row => [row.product._id, row.identityStatus]), [[pureClean._id, 'MATCH']]);
    assert.deepEqual(results.rejected.map(row => row.product._id), [pastel._id, mult._id]);
    assert.equal(results.totalCandidates, 3);
  });

  test('a product the keyword search missed is found by its code', async () => {
    search([PURE_CLEAN]);
    const request = item();
    const { results } = await withStoreNameMatches(catalog([pureClean]), request, allRejected(request, []), [STORES.shufersal]);
    assert.equal(results.matches.length, 1);
    assert.equal(results.totalCandidates, 1);
  });

  test('nothing is added when a requirement is unproven, the product was reported unavailable, or the store already matched', async () => {
    search([PURE_CLEAN]);
    const db = catalog([pureClean]);
    const strict = item({ requirements: ['תלת שכבתי'] });
    assert.deepEqual((await withStoreNameMatches(db, strict, allRejected(strict, [pureClean]), [STORES.shufersal])).added, []);
    const request = item();
    assert.deepEqual((await withStoreNameMatches(db, request, allRejected(request, [pureClean]), [STORES.shufersal], [pureClean._id])).added, []);
    const matched = { ...allRejected(request, []), matches: allRejected(request, [pastel]).rejected };
    assert.equal((await withStoreNameMatches(db, request, matched, [STORES.shufersal])).results, matched);
  });

  test('a website code that fits two catalog products, or an unrelated one, identifies nothing', async () => {
    search([PURE_CLEAN]);
    const request = item();
    const twice = [pureClean, product('190853', 'נייר טואלט אחר')];
    assert.deepEqual((await withStoreNameMatches(catalog(twice), request, allRejected(request, []), [STORES.shufersal])).added, []);
    assert.deepEqual((await withStoreNameMatches(catalog([product('190853', 'במבה אסם')]), request, allRejected(request, []), [STORES.shufersal])).added, []);
  });

  test('only near names are suggested', () => {
    const request = item();
    assert.deepEqual(closestProductNames(request, allRejected(request, [mult, pastel, pureClean])), [pureClean.name]);
    assert.deepEqual(closestProductNames(request, allRejected(request, [mult, pastel])), [], 'another toilet paper is not a near name');
  });
});
