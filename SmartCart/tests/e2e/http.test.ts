/**
 * HTTP-level checks against a production build (`npm run build` first).
 * Starts `next start` on a free port with a disposable, seeded test database.
 * No Gemini calls are made.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { saveStoreSession } from '@/lib/db/store-sessions.repository';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { collections } from '@/lib/db/mongodb';
import { createToppingPoll } from '@/lib/db/topping-polls.repository';
import { listShoppingMemory, previousCart } from '@/lib/db/shopping-memory.repository';
import { applyUiCartEdit } from '@/lib/shopping/cart-service';
import { toCartView } from '@/lib/shopping/cart-view';
import { catalogFixture, referenceItems, STORES } from '../helpers/fixtures';
import { createFakeMatcher } from '../helpers/fake-models';
import { createTestDatabase, databaseSkipReason, type TestDatabase } from '../helpers/test-db';

const skip = databaseSkipReason || (!existsSync('.next/BUILD_ID') && 'Run `npm run build` before the e2e tests.');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No port'))));
    });
  });
}

function stop(child: ChildProcess) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
}

describe('SmartCart over HTTP', { skip }, () => {
  let testDb: TestDatabase;
  let server: ChildProcess;
  let base = '';
  let output = '';

  before(async () => {
    testDb = await createTestDatabase({ seed: true });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(port), '-H', '127.0.0.1'], {
      env: {
        ...process.env, MONGODB_DB_NAME: testDb.name, SMARTCART_PRICE_REFRESH_DISABLED: 'true',
        VERCEL: '1', SMARTCART_CHECKOUT_ENABLED: 'true', SMARTCART_STORE_SESSION_KEY: Buffer.alloc(32, 3).toString('base64')
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    server.stdout?.on('data', chunk => { output += chunk; });
    server.stderr?.on('data', chunk => { output += chunk; });
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) return;
      } catch { /* starting */ }
      await delay(500);
    }
    throw new Error(`Next.js did not start:\n${output}`);
  });

  after(async () => {
    if (server) stop(server);
    await testDb?.cleanup();
  });

  const call = (path: string, init: RequestInit & { cookie?: string } = {}) => fetch(`${base}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.cookie ? { cookie: init.cookie } : {}), ...init.headers }
  });

  test('serves the app shell and health without secrets', async () => {
    const page = await call('/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /SmartCart/u);
    assert.match(html, /<link\s+rel="icon"[^>]+href="\/favicon\.ico(?:\?[^"]*)?"/u);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('x-powered-by'), null);

    const health = await (await call('/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.database, 'connected');
    assert.equal(health.products, catalogFixture.length);
    assert.equal(health.stores.length, 2);
    assert.doesNotMatch(JSON.stringify(health), /mongodb\+srv|AIza/u);
  });

  test('serves the SmartCart favicon at the browser default URL', async () => {
    const response = await call('/favicon.ico');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^image\//u);
    const icon = Buffer.from(await response.arrayBuffer());
    assert.equal(icon.readUInt16LE(0), 0);
    assert.equal(icon.readUInt16LE(2), 1);
    assert.equal(icon.readUInt16LE(4), 3);
  });

  test('both stores open through the basket link, so in-app sign-in is not offered; a malformed login is still rejected', async () => {
    const created = await call('/api/sessions', { method: 'POST' });
    const cookie = created.headers.get('set-cookie')!.split(';')[0]!;
    const checkout = await call('/api/checkout', { cookie });
    assert.equal(checkout.status, 200);
    assert.equal((await checkout.json()).enabled, false);

    const login = await call('/api/checkout/login', { method: 'POST', cookie, body: '{' });
    assert.equal(login.status, 400);
    assert.equal((await login.json()).error.code, 'VALIDATION_ERROR');
  });

  test('a missing supplier photo is a successful empty response and a known photo redirects', async () => {
    const created = await call('/api/sessions', { method: 'POST' });
    const cookie = created.headers.get('set-cookie')!.split(';')[0]!;
    const missing = '7290001201572';
    const available = '7290000042015';
    const photo = 'https://res.cloudinary.com/shufersal/image/upload/product-photo.png';
    await collections.supplierProducts(testDb.db).insertMany([missing, available].map(productCode => ({
      _id: `offer-v1:shufersal:web:${productCode}`, retailer: 'shufersal', productCode, name: null, url: null,
      imageUrl: productCode === available ? photo : null, online: true, fetchedAt: new Date(), expiresAt: new Date(Date.now() + 60_000)
    })));
    const getPhoto = (code: string) => call(`/api/catalog/product-image?${new URLSearchParams({ id: `${STORES.shufersal}:${code}` })}`, {
      cookie, redirect: 'manual'
    });
    const empty = await getPhoto(missing);
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), '');
    const image = await getPhoto(available);
    assert.equal(image.status, 302);
    assert.equal(image.headers.get('location'), photo);
  });

  test('a group link accepts guest votes and reserves building the cart for the host', async () => {
    const sessionResponse = await call('/api/sessions', { method: 'POST' });
    const cookie = sessionResponse.headers.get('set-cookie')!.split(';')[0]!;
    const hostId = decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!;
    const ingredient = (name: string, amount: number) => ({ name, coreSearchTerm: name, quantity: { amount, unit: 'g' as const } });
    const token = await createToppingPoll(testDb.db, hostId, 'he', {
      title: 'ערב פיצה', requestText: 'שכל אחד יבחר תוספת לפיצה',
      base: [ingredient('בצק פיצה', 120)], toppings: [ingredient('זיתים', 40), ingredient('פטריות', 40)]
    });
    const path = `/api/group/${token}`;
    const page = await call(`/group/${token}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /SmartCart/u);
    const guestView = await (await call(path)).json();
    assert.equal(guestView.isHost, false);
    assert.equal(guestView.voters, 0);
    assert.doesNotMatch(JSON.stringify(guestView), /ownerId|requestText|coreSearchTerm/u);
    assert.equal((await (await call(path, { cookie })).json()).isHost, true);
    const guestId = randomUUID();
    const vote = await call(path, { method: 'POST', body: JSON.stringify({ action: 'vote', guestId, choice: '2' }) });
    assert.equal(vote.status, 200);
    assert.equal((await vote.json()).choice, '2');
    const view = await (await call(path, { headers: { 'x-smartcart-guest': guestId } })).json();
    assert.equal(view.choice, '2');
    assert.equal(view.voters, 1);
    assert.equal((await call(path, { method: 'POST', body: JSON.stringify({ action: 'import' }) })).status, 401);
    const other = await call('/api/sessions', { method: 'POST' });
    const otherCookie = other.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await call(path, { method: 'POST', cookie: otherCookie, body: JSON.stringify({ action: 'import' }) })).status, 404);
    assert.equal((await (await call(path)).json()).closed, false);
  });

  test('sessions, cart reads and edits, conflicts and isolation', async () => {
    const anonymous = await call('/api/sessions');
    assert.equal(anonymous.status, 401);
    assert.equal((await anonymous.json()).error.code, 'NO_SESSION');

    const created = await call('/api/sessions', { method: 'POST' });
    assert.equal(created.status, 201);
    const setCookie = created.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /smartcart_session=.+; Path=\/; HttpOnly; SameSite=Lax/u);
    assert.doesNotMatch(setCookie, /Secure/u, 'plain HTTP must not set Secure');
    const cookie = setCookie.split(';')[0]!;
    const body = await created.json();
    assert.equal(body.cart.status, 'EMPTY');
    assert.deepEqual(body.session.messages, []);

    assert.equal((await call('/api/sessions', { cookie })).status, 200);
    const cart = (await (await call('/api/cart', { cookie })).json()).cart;
    assert.equal(cart.revision, 0);

    const stale = await call('/api/cart', { method: 'PATCH', cookie, body: JSON.stringify({ expectedRevision: 7, operation: { op: 'set_mode', mode: 'cheapest' } }) });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, 'CART_CONFLICT');

    const edited = await call('/api/cart', { method: 'PATCH', cookie, body: JSON.stringify({ expectedRevision: 0, operation: { op: 'set_mode', mode: 'preferences-first' } }) });
    assert.equal(edited.status, 200);
    const editedCart = (await edited.json()).cart;
    assert.equal(editedCart.mode, 'preferences-first');
    assert.equal(editedCart.revision, 1);

    const invalid = await call('/api/cart', { method: 'PATCH', cookie, body: JSON.stringify({ expectedRevision: 1, operation: { op: 'drop_everything' } }) });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, 'VALIDATION_ERROR');

    const other = (await call('/api/sessions', { method: 'POST' })).headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await (await call('/api/cart', { cookie: other })).json()).cart.mode, 'cheapest', 'another session never sees this cart');
    const forged = `${cookie.split('.')[0]}.${other.split('.')[1]}`;
    assert.equal((await call('/api/cart', { cookie: forged })).status, 401);
  });

  test('the agent endpoint validates input, origin and session before calling Gemini', async () => {
    const cookie = (await call('/api/sessions', { method: 'POST' })).headers.get('set-cookie')!.split(';')[0]!;
    const empty = await call('/api/agent', { method: 'POST', cookie, body: JSON.stringify({ message: '   ' }) });
    assert.equal(empty.status, 400);
    const tooLong = await call('/api/agent', { method: 'POST', cookie, body: JSON.stringify({ message: 'x'.repeat(2001) }) });
    assert.equal(tooLong.status, 400);
    const crossSite = await call('/api/agent', { method: 'POST', cookie, headers: { Origin: 'https://evil.example' }, body: JSON.stringify({ message: 'milk' }) });
    assert.equal(crossSite.status, 403);
    const noSession = await call('/api/agent', { method: 'POST', body: JSON.stringify({ message: 'milk' }) });
    assert.equal(noSession.status, 401);
    const malformed = await call('/api/agent', { method: 'POST', cookie, body: '{not json' });
    assert.equal(malformed.status, 400);
    const badVia = await call('/api/agent', { method: 'POST', cookie, body: JSON.stringify({ message: 'milk', via: 'telepathy' }) });
    assert.equal(badVia.status, 400);
    const badLanguage = await call('/api/agent', { method: 'POST', cookie, body: JSON.stringify({ message: 'milk', via: 'voice', language: 'Klingon' }) });
    assert.equal(badLanguage.status, 400, 'only supported reply languages');
    const badPhoto = await call('/api/agent', { method: 'POST', cookie, body: JSON.stringify({
      message: 'Make this at home', photo: { mimeType: 'image/jpeg', data: Buffer.from('not an image').toString('base64') }
    }) });
    assert.equal(badPhoto.status, 400, 'a claimed image MIME type does not bypass validation');
  });

  test('a new cart on the same browser retains supplier links without sharing them with another session', async () => {
    const first = await call('/api/sessions', { method: 'POST' });
    const cookie = first.headers.get('set-cookie')!.split(';')[0]!;
    const sessionId = decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!;
    await saveStoreSession(testDb.db, { sessionId, retailer: 'shufersal', account: 'linked@example.invalid', encryptedState: 'encrypted-fixture' });
    const original = await getOrCreateCart(testDb.db, sessionId);
    await saveCart(testDb.db, sessionId, original.revision, { ...mutableFields(original), items: referenceItems(), itemsVersion: 1 });

    const restored = await call('/api/sessions', { cookie });
    assert.equal(restored.headers.get('set-cookie')?.split(';')[0], cookie);
    const restarted = await call('/api/sessions', { method: 'POST', cookie });
    const nextCookie = restarted.headers.get('set-cookie')!.split(';')[0]!;
    const nextId = decodeURIComponent(nextCookie.split('=')[1]!).split('.')[0]!;
    assert.notEqual(nextCookie, cookie);
    assert.equal((await restarted.json()).cart.status, 'EMPTY');
    assert.deepEqual((await previousCart(testDb.db, sessionId, nextId))?.items.map(item => item.product), referenceItems().map(item => item.product));
    const connected = async (cookie: string) => (await (await call('/api/checkout', { cookie })).json()).connections;
    assert.equal((await connected(nextCookie)).find((entry: { retailer: string }) => entry.retailer === 'shufersal')?.account, 'linked@example.invalid');

    const other = await call('/api/sessions', { method: 'POST' });
    const otherCookie = other.headers.get('set-cookie')!.split(';')[0]!;
    assert.ok((await connected(otherCookie)).every((entry: { connected: boolean }) => !entry.connected));
    assert.equal((await call('/api/checkout/login?retailer=shufersal', { method: 'DELETE', cookie: nextCookie })).status, 200);
    assert.ok((await connected(cookie)).every((entry: { connected: boolean }) => !entry.connected));
  });

  test('voice tokens require a session and a same-site request', async () => {
    assert.equal((await call('/api/voice/token', { method: 'POST' })).status, 401);
    const cookie = (await call('/api/sessions', { method: 'POST' })).headers.get('set-cookie')!.split(';')[0]!;
    const crossSite = await call('/api/voice/token', { method: 'POST', cookie, headers: { Origin: 'https://evil.example' } });
    assert.equal(crossSite.status, 403);
  });

  test('a purchased store order is saved for the current shopper only after explicit confirmation', async () => {
    const created = await call('/api/sessions', { method: 'POST' });
    const cookie = created.headers.get('set-cookie')!.split(';')[0]!;
    const owner = decodeURIComponent(cookie.split('=')[1]!).split('.')[0]!;
    const cart = await getOrCreateCart(testDb.db, owner);
    const filled = await saveCart(testDb.db, owner, cart.revision, { ...mutableFields(cart), items: referenceItems(), itemsVersion: 1 });
    const { cart: priced } = await applyUiCartEdit(testDb.db, owner, { expectedRevision: filled.revision, operation: { op: 'recalculate' } },
      { matcher: { callModel: createFakeMatcher().callModel, model: 'fake-matcher' } });
    const storeKey = toCartView(priced).basket!.parts[0]!.storeKey;
    const confirm = (revision: number, storeKey: string, cookie?: string) =>
      call('/api/cart/purchased', { method: 'POST', ...(cookie ? { cookie } : {}), body: JSON.stringify({ revision, storeKey }) });
    assert.deepEqual(await listShoppingMemory(testDb.db, owner), []);
    assert.equal((await confirm(priced.revision, storeKey)).status, 401);
    assert.equal((await confirm(priced.revision - 1, storeKey, cookie)).status, 409);
    assert.equal((await confirm(priced.revision, 'different-store', cookie)).status, 400);
    const saved = await confirm(priced.revision, storeKey, cookie);
    assert.equal(saved.status, 200);
    const pantry = (await listShoppingMemory(testDb.db, owner)).filter(entry => entry.type === 'pantry');
    assert.equal(pantry.length, 4);
    assert.ok(pantry.every(entry => entry.source === 'purchase' && entry.confirmedFor === null && entry.inStock));
  });
});
