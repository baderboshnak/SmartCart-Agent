import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Cart } from '@/lib/shared/types';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { closeMongoClient, collections } from '@/lib/db/mongodb';
import { createSession } from '@/lib/db/sessions.repository';
import { basketLinkResponse } from '@/lib/server/basket-link';
import { sessionCookieHeader } from '@/lib/server/session-cookie';
import { createTestDatabase, databaseSkipReason } from '../helpers/test-db';

const RAMI = 'rami_levy:7290058140886:001:039';
const SHUFERSAL = 'shufersal:7290027600007:002:413';
const MILK = '7290004131074';
const EGGS = '7290000066134';
const SOLD_OUT = '7290000041445';

test('adding to a Rami Levy cart keeps the earlier products that are still sold and names the rest', { skip: databaseSkipReason }, async t => {
  const { db, name, cleanup } = await createTestDatabase();
  const saved = { db: process.env.MONGODB_DB_NAME, key: process.env.SMARTCART_WIZSTORE_CART_LINK_KEY, fetch: globalThis.fetch };
  t.after(async () => {
    globalThis.fetch = saved.fetch;
    for (const [key, value] of [['MONGODB_DB_NAME', saved.db], ['SMARTCART_WIZSTORE_CART_LINK_KEY', saved.key]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await closeMongoClient();
    await cleanup();
  });
  process.env.MONGODB_DB_NAME = name;
  process.env.SMARTCART_WIZSTORE_CART_LINK_KEY = 'fixture-key';

  const record = (storeKey: string, productCode: string) => {
    const [retailer, chainId, subChainId, storeId] = storeKey.split(':');
    return { _id: `${storeKey}:${productCode}`, storeKey, retailer, chainId, subChainId, storeId, productCode, name: `name ${productCode}`,
      package: { quantity: 1, unit: 'l', isWeighted: false }, pricing: { listedPriceIls: 7 } };
  };
  await collections.products(db).insertMany([record(RAMI, MILK), record(RAMI, EGGS), record(RAMI, SOLD_OUT), record(SHUFERSAL, EGGS)] as never[]);

  const { session, token } = await createSession(db);
  const cart = await getOrCreateCart(db, session._id);
  const basketFor = async (storeKey: string) => {
    const basket = { storeKey, retailer: storeKey.split(':')[0], items: [{ itemIndex: 0, products: [{ productId: `${storeKey}:${MILK}`, productCode: MILK,
      productName: 'Milk', packageCount: 3, package: { quantity: 1, unit: 'l', isWeighted: false } }] }] };
    await collections.carts(db).updateOne({ _id: cart._id }, { $set: {
      items: [{ id: 'milk', product: 'milk' }], itemsVersion: 1, selectedStoreKey: null,
      calculation: { status: 'COMPLETE', itemsVersion: 1, itemIds: ['milk'], mode: 'cheapest', result: { recommendedBasket: basket, storeComparisons: [] } }
    } as unknown as Partial<Cart> });
  };

  const requested: string[] = [];
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'www.rami-levy.co.il') {
      return Response.json({ data: [MILK, EGGS].map(barcode => ({ barcode, name: `name ${barcode}`, price: { price: 7 }, available_in: [331] })) });
    }
    if (url.hostname === 'www.shufersal.co.il') return new Response(null, { status: 404 });
    assert.equal(url.origin, 'https://wizstore.co.il', 'no other site is contacted');
    requested.push(url.searchParams.get('items')!);
    return Response.json({ data: { url: url.searchParams.get('chain') === 'שופרסל'
      ? `https://www.shufersal.co.il/online/he/affiliate?items=${url.searchParams.get('items')!.replace(/^(\d+) (\d+)$/u, 'P_$2:$1:false')}`
      : 'https://www.rami-levy.co.il/he/basket?items=fixture' } });
  };
  type Moved = Array<{ productId: string; packageCount: number }>;
  const send = async (storeKey: string, keep?: Moved) => {
    const { revision } = await getOrCreateCart(db, session._id);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    const request = new Request('http://localhost/api/checkout/basket-link', { method: 'POST', headers });
    headers.set('cookie', sessionCookieHeader(session._id, token, request).split(';')[0]!);
    const response = await basketLinkResponse(new Request(request.url, { method: 'POST', headers, body: JSON.stringify({ expectedRevision: revision, storeKey, keep }) }));
    return { status: response.status, body: await response.json() as WizStoreHandoff };
  };
  const kept = (productId: string, packageCount = 1) => ({ productId, packageCount });

  await basketFor(RAMI);
  const added = await send(RAMI, [kept(`${RAMI}:${EGGS}`, 2), kept(`${RAMI}:${MILK}`), kept(`${RAMI}:${SOLD_OUT}`), kept(`${RAMI}:404`), kept(`${SHUFERSAL}:${EGGS}`)]);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(requested, [`3 ${MILK}|2 ${EGGS}`]);
  assert.deepEqual(added.body.notKept, [`${RAMI}:${SOLD_OUT}`, `${RAMI}:404`, `${SHUFERSAL}:${EGGS}`]);

  const replaced = await send(RAMI);
  assert.equal(requested[1], `3 ${MILK}`);
  assert.equal(replaced.body.notKept, undefined);

  await basketFor(SHUFERSAL);
  const refused = await send(SHUFERSAL, [kept(`${SHUFERSAL}:${EGGS}`)]);
  assert.equal(refused.status, 400, 'a link that only adds has nothing to keep');
  assert.equal(requested.length, 2);

  const listed = await send(SHUFERSAL);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(requested[2], `3 ${MILK}`, 'the whole basket is sent every time');
  assert.match(listed.body.url!, /affiliate\?items=P_\d+:3:false$/u);
});
