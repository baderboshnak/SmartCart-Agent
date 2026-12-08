import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareWorkerJournal, withCheckoutOwner } from '@/lib/checkout/worker-journal';
import { workerSignature } from '@/lib/checkout/worker-protocol';
import { createCheckoutWorker } from '@/lib/checkout/worker-server';
import { createTestDatabase, databaseSkipReason } from '../helpers/test-db';

test('checkout HTTP authenticates, retries without duplicate writes, and isolates concurrent owners', { skip: databaseSkipReason }, async () => {
  const { db, cleanup } = await createTestDatabase();
  const key = Buffer.alloc(32, 40);
  const diagnosticKey = Buffer.alloc(32, 41);
  const owner = randomUUID();
  const secondOwner = randomUUID();
  const calls: string[] = [];
  let release!: () => void;
  let started!: () => void;
  const canFinish = new Promise<void>(resolve => { release = resolve; });
  const startedFirst = new Promise<void>(resolve => { started = resolve; });
  const worker = createCheckoutWorker({ db: async () => db, key, diagnosticKey, retailers: ['rami_levy', 'shufersal'],
    readiness: () => ({ database: true, browser: true }),
    async execute(_db, operation) {
      calls.push(operation.owner);
      if (operation.owner === owner) {
        started();
        await canFinish;
      }
      return { resultOwner: operation.owner };
    }
  });
  worker.server.listen(0, '127.0.0.1');
  await once(worker.server, 'listening');
  const url = `http://127.0.0.1:${(worker.server.address() as AddressInfo).port}`;
  const path = '/v1/operations';
  const id = randomUUID();
  const body = JSON.stringify({ action: 'login', owner, input: { retailer: 'shufersal', username: 'fixture@example.invalid', password: 'dummy-fixture-password' } });
  function call(route: string, body: string, options: { key?: Buffer; id?: string; time?: string; signedBody?: string } = {}) {
    const method = body ? 'POST' : 'GET';
    const time = options.time ?? String(Date.now());
    const requestId = options.id ?? randomUUID();
    const signature = workerSignature(options.key ?? key, time, requestId, method, route, options.signedBody ?? body);
    return fetch(url + route, { method, ...(body ? { body } : {}), headers: {
      'x-smartcart-id': requestId, 'x-smartcart-time': time, 'x-smartcart-signature': signature
    } });
  }

  try {
    await prepareWorkerJournal(db);
    assert.equal((await fetch(url + '/readyz')).status, 200);
    assert.equal((await fetch(url + path, { method: 'POST', body })).status, 401);
    assert.equal((await call(path, body, { signedBody: '{}' })).status, 401);
    assert.equal((await call(path, body, { time: String(Date.now() - 121_000) })).status, 401);
    assert.equal((await call('/v1/diagnostics', '')).status, 401);
    assert.equal((await call('/v1/diagnostics', '', { key: diagnosticKey })).status, 200);

    const first = call(path, body, { id });
    await Promise.race([startedFirst, delay(5_000, undefined, { ref: false }).then(() => { throw new Error('Checkout operation did not begin.'); })]);
    const replay = call(path, body, { id });
    const conflict = await call(path, body.replace('dummy-fixture-password', 'changed'), { id });
    assert.equal(conflict.status, 409);

    const overlapping = await call(path, JSON.stringify({ action: 'logout', owner, retailer: 'shufersal' }));
    assert.equal(overlapping.status, 429);
    const second = await call(path, JSON.stringify({ action: 'logout', owner: secondOwner, retailer: 'rami_levy' }));
    assert.deepEqual(await second.json(), { result: { resultOwner: secondOwner } });

    release();
    for (const response of await Promise.all([first, replay, call(path, body, { id })])) {
      assert.deepEqual(await response.json(), { result: { resultOwner: owner } });
    }
    assert.deepEqual(calls, [owner, secondOwner]);
    const records = JSON.stringify(await db.collection('checkout_worker_requests').find().toArray());
    assert.doesNotMatch(records, /dummy-fixture-password|fixture@example\.invalid/u);
  } finally {
    release();
    await new Promise<void>(resolve => worker.server.close(() => resolve()));
    await cleanup();
  }
});

test('checkout owner locks release after an operation failure', { skip: databaseSkipReason }, async () => {
  const { db, cleanup } = await createTestDatabase();
  const owner = randomUUID();
  try {
    await assert.rejects(withCheckoutOwner(db, owner, randomUUID(), async () => { throw new Error('fixture failure'); }), /fixture failure/u);
    assert.equal(await withCheckoutOwner(db, owner, randomUUID(), async () => 'completed'), 'completed');
  } finally {
    await cleanup();
  }
});
