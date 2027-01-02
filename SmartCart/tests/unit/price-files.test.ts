import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePublishedPriceUpdates, readPublishedPriceUpdates } from '@/lib/catalog/published-price-updates';
import { storeFileDetails } from '@/lib/catalog/store-files';

const RAMI_LEVY = 'rami_levy:7290058140886:001:039';
const KESHET = 'keshet_teamim:7290785400000:001:116';
const source = { name: 'PriceFull.gz', version: '202701011257590', date: '2027-01-01' };

const item = (code: string, price: string, status: string, weighted = false) =>
  `<Item><ItemCode>${code}</ItemCode><ItemPrice>${price}</ItemPrice><UnitQty>${weighted ? 'קילוגרם' : 'יחידות'}</UnitQty>` +
  `<Quantity>1</Quantity><bIsWeighted>${weighted ? 1 : 0}</bIsWeighted><ItemStatus>${status}</ItemStatus></Item>`;
const priceList = (chain: string, subchain: string, store: string, ...items: string[]) =>
  `<?xml version="1.0" encoding="utf-8"?><Root><ChainID>${chain}</ChainID><SubChainID>${subchain}</SubChainID><StoreID>${store}</StoreID>` +
  `<Items>${items.join('')}</Items></Root>`;

test('Rami Levy’s renumbered price list is read, and status 0 on every product does not empty the store', async t => {
  const now = new Date('2027-01-01T18:00:00Z');
  const name = 'PriceFull7290058140886-003-039-20270101-125759.GZ';
  const searches: string[] = [], limits: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const { origin, pathname } = new URL(String(input));
    limits.push(init?.signal);
    assert.equal(origin, 'https://url.publishedprices.co.il');
    if (pathname === '/login' || pathname === '/file') return new Response('<meta name="csrftoken" content="token">');
    if (pathname === '/login/user') return new Response(null, { status: 302 });
    if (pathname === '/file/json/dir') {
      const search = (init!.body as URLSearchParams).get('sSearch')!;
      searches.push(search);
      const files = [name, 'PromoFull7290058140886-003-039-20270101-125759.GZ'].filter(file => file.includes(search)).map(fname => ({ fname }));
      return Response.json({ aaData: files, iTotalDisplayRecords: files.length });
    }
    assert.equal(pathname, `/file/d/${name}`);
    return new Response(priceList('7290058140886', '003', '039', item('100', '5.90', '0', true), item('7290014692817', '12.50', '0')));
  });

  const updates = (await readPublishedPriceUpdates(RAMI_LEVY, '202612200906001', now))!;
  assert.ok(searches.includes('-039-20270101'));
  // One limit for all of them ran out while a long list was being saved, before the sale list was read.
  assert.ok(limits.every(Boolean) && new Set(limits).size === limits.length, 'every request has a time limit of its own');
  assert.equal(updates.version, '202701011257590');
  assert.deepEqual(updates.fullSnapshot?.codes, ['100', '7290014692817']);
  const file = { name, version: '202701011257590', date: '2027-01-01' };
  assert.deepEqual([...updates.prices], [
    ['100', { priceIls: 5.9, weighted: true, updatedAt: undefined, source: file }],
    ['7290014692817', { priceIls: 12.5, weighted: false, updatedAt: undefined, source: file }]
  ]);
  assert.equal(await readPublishedPriceUpdates(RAMI_LEVY, updates.version, now), null, 'the same list is not read twice');
  // Without a file it understands, a store would otherwise keep its old prices and nobody would know.
  await assert.rejects(readPublishedPriceUpdates(RAMI_LEVY, updates.version, new Date('2027-01-08T18:00:00Z')), /No recent price file/u);
});

test('a price list still says which products were cancelled and which branch it belongs to', () => {
  const cancelled = (xml: string, storeKey: string) =>
    [...parsePublishedPriceUpdates(xml, storeKey, source)].flatMap(([code, price]) => price && 'inactive' in price ? [code] : []);
  // Once Rami Levy's list tells products apart again, its status counts again.
  assert.deepEqual(cancelled(priceList('7290058140886', '003', '039', item('1', '5', '1'), item('2', '6', '0')), RAMI_LEVY), ['2']);
  assert.deepEqual(cancelled(priceList('7290785400000', '001', '116', item('1', '5', '0')), KESHET), ['1']);

  assert.equal(storeFileDetails('pricefull7290058140886-039-202612190531.gz', RAMI_LEVY, 'price')?.version, '202612190531000', 'the names it used before');
  assert.equal(storeFileDetails('PriceFull7290058140886-003-040-20270101-125759.GZ', RAMI_LEVY, 'price'), null);
  assert.equal(storeFileDetails('PriceFull7290058140886-002-039-20270101-125759.GZ', RAMI_LEVY, 'price'), null);
  assert.equal(storeFileDetails('PriceFull7290785400000-003-116-202701010500.gz', KESHET, 'price'), null);
  assert.equal(storeFileDetails('PromoFull7290785400000-001-116-202701010500.gz', KESHET, 'price'), null, 'a sale file is not a price file');
  assert.equal(storeFileDetails('PromoFull7290785400000-001-116-202701010500.gz', KESHET, 'promo')?.full, true);
  for (const [xml, storeKey] of [
    [priceList('7290058140886', '002', '039', item('1', '5', '1')), RAMI_LEVY],
    [priceList('7290058140886', '003', '040', item('1', '5', '1')), RAMI_LEVY],
    [priceList('7290785400000', '003', '116', item('1', '5', '1')), KESHET]
  ] as const) assert.throws(() => parsePublishedPriceUpdates(xml, storeKey, source), /another branch/u);
});

const listed = (code: string, values: Record<string, string>) => `<Item>${Object.entries({
  ItemCode: code, ItemPrice: '12.90', bIsWeighted: '0', ItemStatus: '1', UnitQty: 'גרם', Quantity: '500', UnitOfMeasure: '100 גרם', ...values
}).map(([name, value]) => `<${name}>${value}</${name}>`).join('')}</Item>`;
const readList = (...items: string[]) => parsePublishedPriceUpdates(priceList('7290785400000', '001', '116', ...items), KESHET, source);

test('a price list names its products, makers and sizes, and its coupons and deposits are no products', () => {
  const prices = readList(
    listed('7290000000001', { ItemName: 'קפה &quot;עלית&quot;  500 גרם', ManufactureName: 'עלית', ManufactureCountry: 'ישראל', ManufactureItemDescription: 'קפה טורקי עלית 500 גרם' }),
    listed('7290000000002', { ItemName: 'קופון 5 שח', ItemPrice: '0.01' }), listed('7290000000003', { ItemName: 'פיקדון בקבוק', ItemPrice: '1.20' }),
    listed('7290000000004', { ItemName: 'שקית', ItemPrice: '0.10' }), listed('7290000000005', { ItemName: 'משלוח מנות גדול', ManufactureName: 'לא ידוע' }),
    listed('100', { ItemName: 'עגבניה', bIsWeighted: '1', Quantity: '1', UnitQty: 'יחידה' }));
  const details = (code: string) => { const price = prices.get(code); return price && 'details' in price ? price.details : null; };
  assert.deepEqual(details('7290000000001'), { productCode: '7290000000001', name: 'קפה "עלית" 500 גרם', description: 'קפה טורקי עלית 500 גרם',
    manufacturer: { name: 'עלית', country: 'ישראל' }, package: { quantity: 500, unit: 'g', isWeighted: false } });
  for (const code of ['7290000000002', '7290000000003', '7290000000004']) assert.ok('inactive' in prices.get(code)!, code);
  assert.equal(details('7290000000005')?.name, 'משלוח מנות גדול');
  assert.equal(details('7290000000005')?.manufacturer, undefined, 'an unknown maker is no maker');
  assert.deepEqual(details('100')?.package, { quantity: 1, unit: 'kg', isWeighted: true });
});
