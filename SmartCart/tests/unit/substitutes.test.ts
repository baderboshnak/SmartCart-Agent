import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { isSuggestion, withoutSearchFiller } from '@/lib/shopping/substitutions';
import { cartItem } from '../helpers/fixtures';

const offer = (name: string, quantity = 1, unit = 'kg') => ({ name, package: { quantity, unit, isWeighted: false } } as CatalogRecord);

test('suggests the same kind of product, not products that only share a word', () => {
  const cucumbers = cartItem({ product: 'מלפפונים', searchTerms: ['מלפפונים'], quantity: { amount: 1, unit: 'kg' } });
  assert.equal(isSuggestion(offer('מלפפון'), cucumbers, 'SAME_PRODUCT', 'mass'), true);
  assert.equal(isSuggestion(offer('מלפפון במלח 7-9', 560, 'g'), cucumbers, 'SPECIAL_VARIANT', 'mass'), false);
  const bananas = cartItem({ product: 'בננות', searchTerms: ['בננות'], quantity: { amount: 1, unit: 'kg' } });
  assert.equal(isSuggestion(offer('יוגורט דניאלה בננה', 200, 'g'), bananas, 'FLAVORED_WITH', 'mass'), false);
  // Nobody judged these yet: the name decides.
  assert.equal(isSuggestion(offer('יוגורט דניאלה בננה', 200, 'g'), bananas, undefined, 'mass'), false);
  assert.equal(isSuggestion(offer('בננה אורגנית'), bananas, undefined, 'mass'), true);
});

test('a search leaves out what a store website adds to fill a short result', () => {
  const penne = ['פסטה פנה מוריני 500ג', 'פנה ריגטה מס73 500 גרם', 'פסטה פנה ללא גלוטן400ג'].map(name => offer(name, 500, 'g'));
  const toothpaste = offer('משחת שיניים אדומה75מל', 75, 'ml');
  assert.deepEqual(withoutSearchFiller([...penne, toothpaste], 'פנה'), penne);
  // Too few products have the words: the store may know the product by another name.
  assert.deepEqual(withoutSearchFiller([penne[0]!, toothpaste], 'פנה'), [penne[0]!, toothpaste]);
  // One of the words is enough to stay.
  const zero = ['קולה זירו 1 ליטר', 'קוקה קולה זירו 1.5 ליטר', 'קולה זירו לימון', 'ספרייט זירו'].map(name => offer(name, 1, 'l'));
  assert.deepEqual(withoutSearchFiller(zero, 'קולה זירו'), zero);
});

test('a line with requirements also gets the same product without one of them', () => {
  const milk = cartItem({ product: 'חלב תנובה 3%', searchTerms: ['חלב', 'חלב תנובה 3%'], requirements: ['תנובה', '3%'], quantity: { amount: 3, unit: 'l' } });
  assert.equal(isSuggestion(offer('חלב טרי 3% רמי לוי', 1, 'l'), milk, 'SPECIAL_VARIANT', 'volume'), true);
  assert.equal(isSuggestion(offer('משקה חלב בטעם קפה', 350, 'ml'), milk, 'SPECIAL_VARIANT', 'volume'), false);
  assert.equal(isSuggestion(offer('חלב עיזים', 100, 'g'), milk, 'SPECIAL_VARIANT', 'volume'), false);
  assert.equal(isSuggestion(offer('פלמוליב תחליב רחצה חלב ודבש', 500, 'ml'), milk, undefined, 'volume'), false);
});

test('a product picked by its exact name can be replaced by the same kind of product', () => {
  const picked = cartItem({ product: 'גבינת מוצרלה מגורדת 200 גרם יורו', searchTerms: ['מוצרלה'], quantity: { amount: 1, unit: 'units' } });
  const other = offer('גבינת מוצרלה מגורדת 18% גד', 300, 'g');
  assert.equal(isSuggestion(other, picked, 'SPECIAL_VARIANT', 'mass'), false);
  assert.equal(isSuggestion(other, picked, 'SPECIAL_VARIANT', 'mass', ['גבינת', 'מוצרלה']), true);
  assert.equal(isSuggestion(offer("פוקאצ'ה עם גבינת מוצרלה", 220, 'g'), picked, 'DERIVED', 'mass', ['גבינת', 'מוצרלה']), false);
});

/** Products, no cached offers and no saved photos. */
function catalog(records: CatalogRecord[]): Db {
  return { collection: (name: string) => ({
    find: (filter: { _id: { $in: string[] } }) => ({
      toArray: async () => name === 'products' ? records.filter(record => filter._id.$in.includes(record._id)) : []
    }),
    bulkWrite: async () => ({})
  }) } as unknown as Db;
}
const listed = (storeKey: string, productCode: string) =>
  ({ _id: `${storeKey}:${productCode}`, retailer: storeKey.split(':')[0], productCode, name: 'חלב', package: { isWeighted: false }, pricing: { listedPriceIls: 7 } } as CatalogRecord);

test('a product Rami Levy leaves out of its answer is out of stock, unless the whole answer is empty', async t => {
  const records = ['7290004131074', '7290000042435'].map(code => listed('rami_levy:7290058140886:001:039', code));
  const [sold, missing] = records.map(record => record._id) as [string, string];
  const db = catalog(records);
  let data: unknown[] = [{ barcode: 7290004131074, name: 'חלב 3%', available_in: [331] }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data }));
  const answered = await supplierProducts(db, [sold, missing], { fresh: true });
  assert.equal(answered[sold]?.offer?.stock, 'inStock');
  assert.equal(answered[missing]?.offer?.stock, 'outOfStock');
  data = [];
  const throttled = await supplierProducts(db, [sold, missing], { fresh: true });
  assert.equal(throttled[missing]?.offer, undefined);
});

test('a missing Shufersal page is out of stock, but a redirect proves nothing', async t => {
  const record = listed('shufersal:7290027600007:002:413', '7290000042015');
  let status = 404;
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status }));
  assert.equal((await supplierProducts(catalog([record]), [record._id], { fresh: true }))[record._id]?.offer?.stock, 'outOfStock');
  status = 200;
  t.mock.method(globalThis, 'fetch', async () => {
    const response = new Response('');
    Object.defineProperty(response, 'url', { value: 'https://www.shufersal.co.il/online/he/' });
    return response;
  });
  assert.equal((await supplierProducts(catalog([record]), [record._id], { fresh: true }))[record._id]?.offer, undefined);
});
