import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test, type TestContext } from 'node:test';
import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { importCatalog } from '@/lib/catalog/import';
import { linkProducts } from '@/lib/catalog/link-products';
import { contentHash, toCatalogRecord } from '@/lib/catalog/normalize';
import { refreshStore } from '@/lib/catalog/refresh-prices';
import { verifyCatalog } from '@/lib/catalog/verify';
import { collections } from '@/lib/db/mongodb';
import { findProducts } from '@/lib/db/products.repository';
import { createTestDatabase, databaseSkipReason, type TestDatabase } from '../helpers/test-db';

// Three chains that publish on the same website, so one stand-in serves the files of all of them.
const HASHUK = 'mahsanei_hashuk:7290661400001:003:097';
const COHEN = 'het_cohen:7290455000004:001:035';
const VICTORY = 'victory:7290696200003:001:097';
const DAY = 86_400_000;
const now = new Date();
const stamp = (date: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem' }).format(date);

/** A barcode with its check digit. */
function barcode(number: number): string {
  const body = String(729_100_000_000 + number);
  const sum = [...body].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return `${body}${(10 - sum % 10) % 10}`;
}

interface Listed { code: string; name?: string; price: number; size?: string; maker?: string; weighted?: boolean; status?: string }
interface Sale { code: string; packs: number; total: number; text: string }
type Files = Record<string, string>;

const root = (storeKey: string, body: string) => {
  const [, chain, subchain, store] = storeKey.split(':');
  return `<Root><ChainID>${chain}</ChainID><SubChainID>${subchain}</SubChainID><StoreID>${store}</StoreID>${body}</Root>`;
};
const fileName = (kind: string, storeKey: string, time: string, date: Date) => {
  const [, chain, subchain, store] = storeKey.split(':');
  return `${kind}${chain}-${subchain}-${store}-${stamp(date).replaceAll('-', '')}-${time}.xml`;
};
/** One price file as the chain publishes it. Sizes are written like "500 גרם". */
function prices(storeKey: string, time: string, products: Listed[], { full = true, date = now } = {}): Files {
  const items = products.map(({ code, name, price, size = '1 יחידה', maker = '', weighted = false, status = '1' }) => {
    const [quantity, unit] = size.split(' ');
    return `<Item><ItemCode>${code}</ItemCode>${name ? `<ItemName>${name}</ItemName>` : ''}<ManufactureName>${maker}</ManufactureName><ItemPrice>${price}</ItemPrice>` +
      `<UnitQty>${unit}</UnitQty><Quantity>${quantity}</Quantity><UnitOfMeasure>${unit}</UnitOfMeasure><bIsWeighted>${weighted ? 1 : 0}</bIsWeighted><ItemStatus>${status}</ItemStatus></Item>`;
  });
  return { [fileName(full ? 'PriceFull' : 'Price', storeKey, time, date)]: root(storeKey, `<Items>${items.join('')}</Items>`) };
}
function sales(storeKey: string, time: string, deals: Sale[], date = now): Files {
  const rows = deals.map(({ code, packs, total, text }, index) => `<Promotion><PromotionID>${index + 1}</PromotionID><PromotionDescription>${text}</PromotionDescription>` +
    `<PromotionStartDateTime>${stamp(new Date(now.getTime() - DAY))}T00:00:00</PromotionStartDateTime><PromotionEndDateTime>${stamp(new Date(now.getTime() + 5 * DAY))}T23:59:00</PromotionEndDateTime>` +
    `<ClubID>0</ClubID><Groups><Group><PromotionItems><PromotionItem><ItemCode>${code}</ItemCode><bIsWeighted>0</bIsWeighted><RewardType>1</RewardType>` +
    `<MinQty>${packs}</MinQty><DiscountedPrice>${total}</DiscountedPrice></PromotionItem></PromotionItems></Group></Groups></Promotion>`);
  return { [fileName('PromoFull', storeKey, time, date)]: root(storeKey, `<Promotions>${rows.join('')}</Promotions>`) };
}
/** Serves these files, and only these, until they are replaced. */
function serve(t: TestContext, ...first: Files[]) {
  let files: Files = Object.assign({}, ...first);
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const { origin, pathname, searchParams } = new URL(String(input));
    assert.equal(origin, 'https://laibcatalog.co.il');
    const chain = searchParams.get('edi');
    if (pathname === '/webapi/api/getfiles') return Response.json(Object.keys(files).filter(name => name.includes(chain!)).map(name => ({ fileName: name })));
    return new Response(files[pathname.split('/').at(-1)!] ?? null);
  });
  return (...next: Files[]) => { files = Object.assign({}, ...next); };
}

describe('the stores’ published lists in MongoDB Atlas', { skip: databaseSkipReason }, () => {
  let testDb: TestDatabase;
  let db: Db;
  before(async () => { testDb = await createTestDatabase(); db = testDb.db; });
  after(async () => { await testDb?.cleanup(); });
  beforeEach(async () => { await Promise.all([collections.products(db).deleteMany({}), collections.stores(db).deleteMany({})]); });

  const stored = (storeKey: string, code: string) => collections.products(db).findOne({ _id: `${storeKey}:${code}` });
  const store = async (storeKey: string) => (await collections.stores(db).findOne({ _id: storeKey }))!;
  /** Reads the store's lists as if 15 minutes had passed. */
  const read = async (storeKey: string, at = now) => {
    await collections.stores(db).updateOne({ _id: storeKey }, { $unset: { 'refresh.nextCheckAt': '' } });
    return refreshStore(db, storeKey, at);
  };
  const found = async (words: string, storeKey: string) => (await findProducts(db, { terms: [words], storeKeys: [storeKey] })).products;
  const inCatalog = (storeKey: string, code: string, name: string, price: number): CatalogRecord => {
    const [retailer, chainId, subChainId, storeId] = storeKey.split(':') as [string, string, string, string];
    return { _id: `${storeKey}:${code}`, retailer, chainId, subChainId, storeId, productCode: code, name,
      package: { quantity: 1, unit: 'unit', isWeighted: false }, pricing: { listedPriceIls: price }, snapshotDate: '2026-12-09', source: { priceFile: 'old' } };
  };
  const importOld = (...records: CatalogRecord[]) => importCatalog(db, records, { sourceFile: 'old', sourceSha256: 'old' });

  test('a full list brings new products, names, sizes and prices, and hides what the store no longer sells', async t => {
    const [coffee, gone, tea, coupon] = [1, 2, 3, 4].map(barcode) as [string, string, string, string];
    await importOld(inCatalog(HASHUK, coffee, 'קפה נמס', 10), inCatalog(HASHUK, gone, 'קקאו', 8));
    const publish = serve(t, prices(HASHUK, '0100', [
      { code: coffee, name: 'קפה נמס עלית 200 גרם', price: 21.9, size: '200 גרם', maker: 'עלית' }, { code: tea, name: 'תה ירוק', price: 12.5, maker: 'ויסוצקי' },
      { code: '77', name: 'עגבניה', price: 5.9, weighted: true }, { code: coupon, name: 'קופון 5 ש"ח', price: 0.01 }
    ]));
    assert.deepEqual(await refreshStore(db, HASHUK, now), { storeKey: HASHUK, status: 'checked', added: 2, changed: 1, hidden: 1, sales: 0 });
    assert.equal((await refreshStore(db, HASHUK, now)).status, 'skipped', 'a store is read once in 15 minutes');

    const updated = (await stored(HASHUK, coffee))!;
    assert.deepEqual([updated.name, updated.package, updated.manufacturer, updated.pricing], ['קפה נמס עלית 200 גרם', { quantity: 200, unit: 'g', isWeighted: false },
      { name: 'עלית' }, { listedPriceIls: 21.9, listedPriceCents: 2190 }]);
    assert.equal(updated.catalog.contentHash, contentHash(toCatalogRecord(updated)));
    assert.equal((await stored(HASHUK, gone))!.catalog.inactive, true);
    assert.deepEqual((await stored(HASHUK, '77'))!.package, { quantity: 1, unit: 'kg', isWeighted: true });
    assert.equal(await stored(HASHUK, coupon), null);
    const { productCount, weightedProductCount, displayName, refresh } = await store(HASHUK);
    assert.deepEqual([productCount, weightedProductCount, displayName], [3, 1, 'Mahsanei Hashuk · store 097']);
    assert.ok(refresh!.checkedAt && !refresh!.failure);

    await linkProducts(db);
    assert.deepEqual((await found('קפה עלית', HASHUK)).map(product => product.pricing.listedPriceIls), [21.9]);
    assert.equal((await found('קקאו', HASHUK)).length, 0);

    // A change list names only what changed: it can bring a price, take a product off sale and bring it back.
    publish(prices(HASHUK, '0100', []), prices(HASHUK, '0900', [{ code: `0${tea}`, price: 11 }, { code: coffee, price: 21.9, status: '0' }], { full: false }));
    assert.equal((await read(HASHUK)).changed, 2);
    assert.deepEqual([(await stored(HASHUK, tea))!.pricing.listedPriceIls, (await stored(HASHUK, coffee))!.catalog.inactive, (await stored(HASHUK, '77'))!.catalog.inactive], [11, true, undefined]);
    publish(prices(HASHUK, '1000', [{ code: coffee, price: 19.9 }], { full: false }));
    await read(HASHUK);
    await linkProducts(db);
    assert.deepEqual((await found('קפה', HASHUK)).map(product => product.pricing.listedPriceIls), [19.9]);
    const report = await verifyCatalog(db);
    assert.equal(report.passed, true, JSON.stringify(report.checks.filter(check => !check.passed)));
  });

  test('a list without many products that were there yesterday is believed only when another day agrees', async t => {
    const all = Array.from({ length: 120 }, (_, index) => ({ code: barcode(100 + index), name: `מוצר מספר ${index}`, price: 10 }));
    const publish = serve(t, prices(COHEN, '0100', all));
    assert.equal((await read(COHEN)).added, 120);
    publish(prices(COHEN, '0200', all.slice(0, 60)));
    const short = await read(COHEN);
    assert.deepEqual([short.hidden, short.missing], [0, 60]);
    assert.deepEqual((await store(COHEN)).refresh!.shortList, { date: stamp(now), missing: 60 });
    assert.equal((await store(COHEN)).productCount, 120);

    const tomorrow = new Date(now.getTime() + DAY);
    publish(prices(COHEN, '0100', all.slice(0, 60), { date: tomorrow }));
    const believed = await read(COHEN, tomorrow);
    assert.deepEqual([believed.hidden, believed.missing], [60, undefined]);
    const { productCount, refresh } = await store(COHEN);
    assert.deepEqual([productCount, refresh!.shortList], [60, undefined]);
  });

  test('the lists of several stores complete each other, and an impossible price waits', async t => {
    const code = barcode(7);
    const full = { code, name: 'שוקולד פרה חלב במילוי תות 100 גרם', price: 7.9, size: '100 גרם', maker: 'עלית' };
    const publish = serve(t, prices(HASHUK, '0100', [full]), prices(COHEN, '0100', [{ code, name: 'שוק.פרה חלב תות', price: 8.9 }]),
      prices(VICTORY, '0100', [{ code, name: 'שוקולד פרה תות', price: 0.9 }]));
    for (const storeKey of [HASHUK, COHEN, VICTORY]) assert.equal((await read(storeKey)).added, 1, storeKey);
    await linkProducts(db);
    const [cohen] = await found('שוקולד במילוי עלית', COHEN);
    assert.deepEqual([cohen!.name, cohen!.manufacturer, cohen!.package, cohen!.pricing.listedPriceIls],
      [full.name, { name: 'עלית' }, { quantity: 100, unit: 'g', isWeighted: false }, 8.9]);
    assert.equal((await stored(COHEN, code))!.name, 'שוק.פרה חלב תות', 'the store’s own text is kept');
    assert.equal((await found('שוקולד', VICTORY)).length, 0);

    publish(prices(VICTORY, '0200', [{ code, name: 'שוקולד פרה תות', price: 9 }]));
    await read(VICTORY);
    await linkProducts(db);
    assert.deepEqual((await found('שוקולד', VICTORY)).map(product => product.pricing.listedPriceIls), [9]);
  });

  test('sales count from the sale list until it leaves them out', async t => {
    const [soap, juice] = [barcode(21), barcode(22)];
    const list = prices(HASHUK, '0100', [{ code: soap, name: 'סבון', price: 10 }, { code: juice, name: 'מיץ', price: 12 }]);
    const publish = serve(t, list, sales(HASHUK, '0110', [{ code: soap, packs: 1, total: 7.5, text: 'סבון ב-7.5' }, { code: juice, packs: 2, total: 20, text: '2 מיץ ב-20' }]));
    assert.equal((await read(HASHUK)).sales, 2);
    await linkProducts(db);
    const [onSale] = await found('סבון', HASHUK), [bundle] = await found('מיץ', HASHUK);
    assert.deepEqual([onSale!.pricing.listedPriceIls, onSale!.pricing.regularPriceIls, onSale!.deals], [7.5, 10, undefined]);
    assert.deepEqual([bundle!.pricing.listedPriceIls, bundle!.deals!.map(deal => [deal.quantity, deal.totalIls])], [12, [[2, 20]]]);

    publish(list, sales(HASHUK, '0210', [{ code: juice, packs: 2, total: 20, text: '2 מיץ ב-20' }]));
    assert.equal((await read(HASHUK)).sales, 1);
    assert.equal((await found('סבון', HASHUK))[0]!.pricing.listedPriceIls, 10);
  });

  test('a failed reading is saved with its reason, and the next good one clears it', async t => {
    const publish = serve(t, { 'PriceFull-of-nobody.xml': '' });
    t.mock.method(console, 'warn', () => {});
    const failed = await read(HASHUK);
    assert.equal(failed.status, 'failed');
    const after = (await store(HASHUK)).refresh!;
    assert.match(after.failure!.reason, /No recent full price list/u);
    assert.equal(after.checkedAt, undefined);
    publish(prices(HASHUK, '0100', [{ code: barcode(31), name: 'לחם', price: 8 }]));
    assert.equal((await read(HASHUK)).status, 'checked');
    const { failure, checkedAt } = (await store(HASHUK)).refresh!;
    assert.deepEqual([failure, checkedAt! > now], [undefined, true]);
  });

  test('products get new search words and their barcode when the way of making them changes', async t => {
    const code = barcode(41);
    const list = prices(HASHUK, '0100', [{ code, name: 'תפו"א לבן', price: 5 }]);
    serve(t, list);
    await read(HASHUK);
    await linkProducts(db);
    // As a version before this one left it.
    await collections.products(db).updateOne({ productCode: code }, { $set: { searchTokens: ['תפו', 'א', 'לבן'] }, $unset: { barcode: '' } });
    await collections.stores(db).updateOne({ _id: HASHUK }, { $set: { 'refresh.format': 0 } });
    assert.equal((await found('תפוחי אדמה', HASHUK)).length, 0);
    await read(HASHUK);
    assert.equal((await stored(HASHUK, code))!.barcode, code);
    assert.equal(await linkProducts(db), 1);
    assert.equal((await found('תפוחי אדמה', HASHUK)).length, 1);
    assert.equal(await linkProducts(db), 0, 'nothing waits any more');
  });
});
