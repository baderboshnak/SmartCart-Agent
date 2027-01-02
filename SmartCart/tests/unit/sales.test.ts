import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { packsPrice, weighedPrice } from '@engine/smartcart-pack-price.mjs';
import { shoppingRecord, type StoredProduct } from '@/lib/catalog/shopping-record';
import { israelTime, type StoreDeal } from '@/lib/catalog/store-deals';
import { saveWebsitePrices } from '@/lib/catalog/website-prices';
import { priceAge, saleEnd } from '@/lib/client/format';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { COLLECTIONS } from '@/lib/db/mongodb';
import type { Cart } from '@/lib/shared/types';
import { applyUiCartEdit } from '@/lib/shopping/cart-service';
import { summarizeCalculationForAgent, toCartView } from '@/lib/shopping/cart-view';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher } from '../helpers/fake-models';
import { catalogFixture, referenceItems, STORES } from '../helpers/fixtures';

const deal = (quantity: number, totalIls: number, fields: Partial<StoreDeal> = {}): StoreDeal => ({ quantity, totalIls, limit: 0, label: '', ...fields });

test('several packs cost what the best running sale makes of them', () => {
  const price = (count: number, deals: StoreDeal[] = [], pricing = {}) => packsPrice({ listedPriceIls: 12, ...pricing }, deals, count).cents / 100;
  assert.equal(price(3), 36);
  assert.equal(price(3, [], { listedPriceIls: 10, regularPriceIls: 12, saleLimit: 2 }), 32, 'only the first two packs are cheaper');
  assert.deepEqual([1, 2, 3, 4, 5].map(count => price(count, [deal(2, 20)])), [12, 20, 32, 40, 52]);
  assert.equal(price(4, [deal(2, 20, { limit: 1 })]), 44, 'the sale counts once per customer');
  assert.equal(price(2, [deal(2, 30)]), 24, 'a sale that costs more is not used');
  assert.equal(price(6, [deal(2, 20), deal(3, 27)]), 54, 'the better of two sales');
  assert.equal(packsPrice({ listedPriceIls: 12 }, [deal(2, 20)], 3).regularCents, 3600);
});

test('a sale by weight counts for the bought weight, up to its limit', () => {
  const kilo = 1_000_000;
  const tomatoes = { listedPriceIls: 4.9, regularPriceIls: 6.9 };
  assert.deepEqual(weighedPrice(tomatoes, kilo, 1.5 * kilo), { cents: 735, regularCents: 1035 });
  assert.equal(weighedPrice({ ...tomatoes, saleLimit: 1 }, kilo, 1.5 * kilo).cents, 490 + 345);
});

const now = new Date('2027-01-02T12:00:00Z'); // 14:00 in Israel
const juice = (fields: Partial<StoredProduct> = {}): StoredProduct => ({
  _id: `${STORES.shufersal}:7290000000015`, retailer: 'shufersal', chainId: '1', subChainId: '2', storeId: '3', productCode: '7290000000015',
  name: 'מיץ תפוזים', package: { quantity: 1, unit: 'l', isWeighted: false }, pricing: { listedPriceIls: 12 }, ...fields
});

test('shopping sees the price of today: the running sale, or what the website asks', () => {
  const running = { startsAt: '2027-01-01T00:00:00', endsAt: '2027-01-05T23:59:59' };
  const deals = [
    deal(1, 9.9, running), deal(2, 18, running),
    deal(1, 5, { startsAt: '2026-12-20T00:00:00', endsAt: '2027-01-02T13:59:59' }), deal(1, 4, { startsAt: '2027-01-02T14:30:00', endsAt: '2027-01-09T23:59:59' })
  ];
  const seen = (fields: Partial<StoredProduct>, at = now) => { const { pricing, deals: packs } = shoppingRecord(juice(fields), at); return { ...pricing, packs: packs?.map(({ totalIls }) => totalIls) }; };
  assert.deepEqual(seen({ deals }), { listedPriceIls: 9.9, regularPriceIls: 12, saleEndsAt: running.endsAt, packs: [18] });
  assert.equal(seen({ deals }, new Date('2027-01-02T12:45:00Z')).listedPriceIls, 4, 'the next sale has started');
  assert.deepEqual(seen({ deals }, new Date('2027-01-10T12:00:00Z')), { listedPriceIls: 12, packs: undefined });

  // Shufersal's website shows one price, with the sale.
  const website = (priceIls: number, fields = {}) => ({ website: { priceIls, checkedAt: new Date('2027-01-02T10:30:00Z'), ...fields } });
  assert.deepEqual(seen({ deals, ...website(9.9) }), seen({ deals }));
  assert.deepEqual(seen({ deals, ...website(11) }), { listedPriceIls: 11, packs: [18] });
  assert.equal(seen({ ...website(11) }, new Date('2027-01-03T10:31:00Z')).listedPriceIls, 12, 'after a day the price list counts again');
  // Rami Levy's shows the regular price beside its own sales.
  assert.deepEqual(seen({ deals, ...website(13, { deals: [deal(2, 22)] }) }), { listedPriceIls: 13, packs: [22] });
  assert.equal(shoppingRecord(juice(website(11)), now).priceUpdatedAt, '2027-01-02T12:30:00');
});

test('a website price is kept only when it says something else than the price list, and can be true', async () => {
  const { db, tables } = fixtureDb([juice() as CatalogRecord]);
  const [row] = tables.get(COLLECTIONS.products)!;
  const asks = async (priceIls: number) => saveWebsitePrices(db, { [row!._id as string]: { offer: { priceIls, stock: 'inStock', checkedAt: now.toISOString() } } }, now);
  assert.equal((await asks(12)).size, 0);
  assert.equal(row!.website, undefined);
  assert.equal([...(await asks(10.5)).values()][0]?.pricing.listedPriceIls, 10.5);
  assert.deepEqual(row!.website, { priceIls: 10.5, checkedAt: now });
  assert.equal((await asks(1)).size, 0, 'a page that shows another product');
  assert.equal([...(await asks(12)).values()][0]?.pricing.listedPriceIls, 12, 'back to the price on the list');
  assert.equal(row!.website, undefined);
});

/** A priced cart with the four reference products in the first two stores. */
async function shopper(change: (rows: { products: StoredProduct[]; stores: Array<Record<string, unknown>> }) => void = () => {}) {
  const { db, tables } = fixtureDb(catalogFixture);
  const rows = (name: string) => tables.get(name) as never;
  change({ products: rows(COLLECTIONS.products), stores: rows(COLLECTIONS.stores) });
  const matcher = createFakeMatcher();
  const empty = await getOrCreateCart(db, 'session_sales', [STORES.shufersal, STORES.ramiLevy]);
  await saveCart(db, 'session_sales', empty.revision, { ...mutableFields(empty), items: referenceItems(), mode: 'cheapest', itemsVersion: 1 });
  const { cart } = await applyUiCartEdit(db, 'session_sales', { expectedRevision: empty.revision + 1, operation: { op: 'recalculate' } },
    { matcher: { callModel: matcher.callModel, model: `sales-${Math.random()}` } });
  const saved = tables.get(COLLECTIONS.carts)![0] as unknown as Cart;
  return { db, cart, saved, view: toCartView(cart) };
}
const milkLine = (view: ReturnType<typeof toCartView>) => view.basket!.lines.find(line => line.itemId === 'itm_milk')!;

test('a sale lowers the basket, and the customer and the assistant see why', async () => {
  const before = await shopper();
  const [bought] = milkLine(before.view).products;
  assert.equal(bought!.packageCount, 2);
  assert.equal(milkLine(before.view).regularPriceIls, undefined);
  const saleIls = Math.round(bought!.linePriceIls * 100 - 150) / 100;
  const endsAt = israelTime(new Date(Date.now() + 2 * 86_400_000));
  const { db, cart, saved, view } = await shopper(({ products, stores }) => {
    products.find(product => product._id === bought!.productId)!.deals = [deal(2, saleIls, { endsAt })];
    for (const store of stores) store.priceUpdatedAtRange = { min: '2027-01-02T12:10:13', max: '2027-01-02T12:10:13' };
  });
  assert.equal(view.basket!.storeKey, before.view.basket!.storeKey);
  assert.equal(Math.round((before.view.basket!.totalPriceIls - view.basket!.totalPriceIls) * 100), 150);
  const line = milkLine(view);
  assert.equal(line.totalPriceIls, saleIls);
  assert.equal(line.regularPriceIls, bought!.linePriceIls);
  assert.deepEqual(line.products[0]!.sale, { quantity: 2, totalIls: saleIls, endsAt });
  assert.ok(view.stores.every(store => store.pricesFrom === '2027-01-02T12:10:13'));
  const summary = JSON.stringify(summarizeCalculationForAgent(cart));
  assert.ok(summary.includes(`(sale: 2 for ₪${saleIls}, until ${endsAt.slice(0, 10)}; regular price ₪${bought!.linePriceIls})`), summary.slice(0, 900));

  // When the sale is over, the saved total is no longer true.
  assert.ok((await getCart(db, 'session_sales'))!.calculation);
  for (const store of saved.calculation!.result.storeComparisons) {
    for (const basket of [store.cheapest, store.preferencesFirst]) {
      for (const product of basket.items.flatMap(item => item.products)) if (product.saleEndsAt) product.saleEndsAt = '2026-12-31T23:59:59';
    }
  }
  assert.equal(toCartView((await getCart(db, 'session_sales'))!).status, 'NEEDS_CALCULATION');
});

test("the basket counts with the price on the store's website", async t => {
  const previous = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = previous; });
  const listed = new Map(catalogFixture.filter(product => product.retailer === 'rami_levy').map(product => [product.productCode.replace(/^0+/u, ''), product]));
  // Rami Levy's website asks ₪1 more than its price list for everything, and does not answer as Shufersal.
  t.mock.method(globalThis, 'fetch', async (url: string | URL, options?: RequestInit) => {
    if (!String(url).includes('rami-levy')) return new Response(null, { status: 503 });
    const { items } = JSON.parse(String(options!.body)) as { items: string };
    return Response.json({ data: items.split(',').map(barcode => ({
      barcode, name: listed.get(barcode)!.name, price: { price: Math.round(listed.get(barcode)!.pricing.listedPriceIls * 100 + 100) / 100 }, available_in: [331], sale: []
    })) });
  });
  t.mock.method(console, 'warn', () => {});
  const { view, cart } = await shopper();
  assert.equal(cart.calculation!.verification.passed, true, cart.calculation!.verification.failures.join('\n'));
  const store = cart.calculation!.result.storeComparisons.find(entry => entry.storeKey === STORES.ramiLevy)!;
  const lines = store.cheapest.items.flatMap(item => item.products);
  assert.ok(lines.length >= 4);
  for (const line of lines.filter(line => !line.package.isWeighted)) {
    assert.equal(line.listedUnitPriceIls, Math.round(listed.get(line.productCode!.replace(/^0+/u, ''))!.pricing.listedPriceIls * 100 + 100) / 100, line.productName);
  }
  const pricesFrom = view.stores.find(entry => entry.storeKey === STORES.ramiLevy)!.pricesFrom!;
  assert.equal(pricesFrom.slice(0, 10), israelTime(new Date()).slice(0, 10), 'its prices count from the moment the website was asked');
});

test('customers read how old prices are, and when a sale ends', () => {
  assert.deepEqual(priceAge('2027-01-02T00:10:18', 'en', now), { label: 'today, 00:10', old: false });
  assert.deepEqual(priceAge('2027-01-01T23:50:00', 'en', now), { label: 'yesterday, 23:50', old: false });
  assert.deepEqual(priceAge('2026-12-31T23:50:00', 'en', now), { label: '31 Dec', old: true });
  assert.equal(priceAge('2027-01-02T08:00:00', 'he', now).label, 'היום, 08:00');
  // 22:30 in London is already the next day in Israel.
  assert.equal(priceAge('2027-01-02T20:00:00', 'en', new Date('2027-01-02T22:30:00Z')).label, 'yesterday, 20:00');
  assert.equal(saleEnd('2027-01-05T23:59:59', 'en', now), '5 Jan');
  assert.equal(saleEnd('2099-12-31T23:59:59', 'en', now), null);
  assert.equal(saleEnd(undefined), null);
});
