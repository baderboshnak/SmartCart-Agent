import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Db } from 'mongodb';
import { checkoutFailureReason } from '@/lib/checkout/diagnostics';
import { getCheckoutStatus } from '@/lib/checkout/service';
import { availableWorkerRetailers } from '@/lib/checkout/worker-client';
import { CHECKOUT_SIGNING_WINDOW_MS, workerSignature } from '@/lib/checkout/worker-protocol';
import { createCheckoutWorker } from '@/lib/checkout/worker-server';
import { AppError } from '@/lib/shared/errors';

test('checkout waits through a slow worker start and distinguishes unavailable from no approved retailers', async t => {
  let reply = { ready: true, retailers: ['shufersal'] };
  const worker = createServer(async (_request, response) => {
    if (reply.retailers.length > 0) await delay(2_750);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ result: reply }));
  });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  t.after(() => new Promise<void>(resolve => worker.close(() => resolve())));
  const address = worker.address();
  assert.ok(address && typeof address !== 'string');

  const env = {
    VERCEL: '',
    SMARTCART_CHECKOUT_ENABLED: 'true',
    SMARTCART_CHECKOUT_SERVICE_URL: `http://127.0.0.1:${address.port}`,
    SMARTCART_CHECKOUT_SERVICE_KEY: 'a'.repeat(64)
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  const db = { collection: () => ({ find: () => ({ toArray: async () => [] }) }) } as unknown as Db;
  const status = await getCheckoutStatus(db, 'fixture-owner');
  assert.equal(status.enabled, true);
  assert.equal(status.connections.find(connection => connection.retailer === 'shufersal')?.available, true);
  assert.equal(status.connections.find(connection => connection.retailer === 'rami_levy')?.available, false);

  reply = { ready: true, retailers: [] };
  assert.equal((await getCheckoutStatus(db, 'fixture-owner')).enabled, false);

  reply = { ready: false, retailers: [] };
  await assert.rejects(getCheckoutStatus(db, 'fixture-owner'), (error: unknown) =>
    error instanceof AppError && error.code === 'CHECKOUT_WORKER_UNAVAILABLE' && error.status === 503);

  process.env.SMARTCART_CHECKOUT_SERVICE_KEY = 'invalid';
  await assert.rejects(availableWorkerRetailers(), error => checkoutFailureReason(error) === 'worker-service-key');

  process.env.SMARTCART_CHECKOUT_SERVICE_URL = env.SMARTCART_CHECKOUT_SERVICE_URL + '/readyz';
  await assert.rejects(availableWorkerRetailers(), error => checkoutFailureReason(error) === 'worker-service-url');
});

test('checkout worker logs a bounded, sanitized reason for each authentication failure', async t => {
  const messages: string[] = [];
  t.mock.method(console, 'warn', (_prefix: string, entry: string) => { messages.push(entry); });
  const key = Buffer.alloc(32, 10);
  const { server } = createCheckoutWorker({
    key, retailers: [], readiness: () => ({ database: true, browser: true }),
    db: async () => { throw new Error('Readiness must not use the database.'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const path = '/v1/readiness';
  const url = `http://127.0.0.1:${address.port}${path}`;
  const time = String(Date.now());
  const id = randomUUID();
  const sign = (secret: Buffer, timestamp: string) => ({
    'x-smartcart-id': id, 'x-smartcart-time': timestamp,
    'x-smartcart-signature': workerSignature(secret, timestamp, id, 'GET', path, '')
  });
  const bad = sign(Buffer.alloc(32, 11), time);
  const stale = sign(key, String(Date.now() - CHECKOUT_SIGNING_WINDOW_MS - 1_000));
  const denied: string[] = [];
  for (const headers of [{}, stale, bad, bad]) {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 401);
    denied.push(await response.text());
  }
  assert.ok(denied.every(body => body === denied[0]));
  assert.deepEqual(messages.map(entry => JSON.parse(entry).reason),
    ['invalid-headers', 'timestamp-outside-window', 'signature-mismatch']);
  assert.ok(messages.every(entry => !entry.includes(bad['x-smartcart-signature'])));
  const ready = await fetch(url, { headers: sign(key, time) });
  assert.deepEqual(await ready.json(), { result: { ready: true, retailers: [] } });
});
