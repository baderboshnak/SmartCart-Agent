import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { workerSignature } from '@/lib/checkout/worker-protocol';
import { createTestDatabase, databaseSkipReason } from '../helpers/test-db';

async function nextPort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('Could not allocate a port.');
  return address.port;
}

async function ready(url: string): Promise<void> {
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
    if (response?.ok) return;
    await delay(350);
  }
  throw new Error(`Local test service did not become ready at ${url}.`);
}

function stop(child?: ChildProcess): void {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
}

test('the production Next build calls the persistent checkout worker over signed HTTP', {
  skip: databaseSkipReason || (!existsSync('.next/BUILD_ID') && 'Run the Next.js production build first.'),
  timeout: 100_000
}, async () => {
  const { db, name, cleanup } = await createTestDatabase();
  const key = randomBytes(32);
  const diagnosticKey = randomBytes(32);
  let worker: ChildProcess | undefined;
  let gateway: ChildProcess | undefined;
  try {
    const workerPort = await nextPort();
    const gatewayPort = await nextPort();
    const workerOrigin = `http://127.0.0.1:${workerPort}`;
    const gatewayOrigin = `http://127.0.0.1:${gatewayPort}`;
    const env = {
      ...process.env,
      VERCEL: '',
      MONGODB_DB_NAME: name,
      SMARTCART_CHECKOUT_ENABLED: 'true',
      SMARTCART_CHECKOUT_SERVICE_KEY: key.toString('hex')
    };
    worker = spawn(process.execPath, ['--import', 'tsx', 'scripts/checkout-worker.ts'], {
      env: { ...env, PORT: String(workerPort), HOST: '127.0.0.1',
        SMARTCART_CHECKOUT_AUTHORIZED_RETAILERS: '',
        SMARTCART_STORE_SESSION_KEY: randomBytes(32).toString('base64'),
        SMARTCART_CHECKOUT_DIAGNOSTIC_KEY: diagnosticKey.toString('hex') },
      stdio: 'ignore'
    });
    await ready(workerOrigin + '/readyz');
    const id = randomUUID();
    const timestamp = String(Date.now());
    const path = '/v1/diagnostics';
    assert.equal((await fetch(workerOrigin + path)).status, 401);
    const diagnostics = await fetch(workerOrigin + path, { headers: {
      'x-smartcart-id': id, 'x-smartcart-time': timestamp,
      'x-smartcart-signature': workerSignature(diagnosticKey, timestamp, id, 'GET', path, '')
    } });
    assert.match((await diagnostics.json()).result.chromium, /^\d+\./u);

    gateway = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(gatewayPort), '-H', '127.0.0.1'], {
      env: { ...env, SMARTCART_CHECKOUT_SERVICE_URL: workerOrigin, SMARTCART_STORE_SESSION_KEY: '' },
      stdio: 'ignore'
    });
    await ready(gatewayOrigin + '/api/health');
    const session = await fetch(gatewayOrigin + '/api/sessions', { method: 'POST' });
    assert.equal(session.status, 201);
    const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
    const status = await (await fetch(gatewayOrigin + '/api/checkout', { headers: { cookie } })).json();
    assert.equal(status.enabled, false);
    assert.ok(status.connections.every((connection: { available: boolean }) => !connection.available));

    for (const retailer of ['rami_levy', 'shufersal']) {
      const r = await fetch(gatewayOrigin + '/api/checkout/login', {
        method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ retailer, code: '314159' })
      });
      assert.equal(r.status, 503);
      assert.equal((await r.json()).error.code, 'STORE_ACCESS_NOT_APPROVED');
    }
    assert.equal(await db.collection('checkout_worker_requests').countDocuments(), 2);
  } finally {
    stop(gateway);
    stop(worker);
    await cleanup();
  }
});
