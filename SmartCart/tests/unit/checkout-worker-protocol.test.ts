import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { checkoutFailureReason } from '@/lib/checkout/diagnostics';
import { StoreLoginSchema, validWorkerSignature, workerSignature } from '@/lib/checkout/worker-protocol';

test('the checkout signature binds route, method, timestamp, request ID, and credentials without storing them', () => {
  const key = Buffer.alloc(32, 1);
  const id = randomUUID();
  const time = '1796715347249';
  const path = '/v1/operations';
  const body = '{"action":"logout"}';
  const sign = (...args: Parameters<typeof workerSignature>) => workerSignature(...args);
  const sig = sign(key, time, id, 'POST', path, body);
  assert.equal(validWorkerSignature(sig, sign(key, time, id, 'POST', path, body)), true);
  assert.equal(validWorkerSignature(sig, sign(key, time, id, 'GET', path, body)), false);
  assert.equal(validWorkerSignature(sig, sign(key, time, id, 'POST', '/v1/diagnostics', body)), false);
  assert.equal(validWorkerSignature(sig, sign(key, time, id, 'POST', path, '{}')), false);
  assert.equal(validWorkerSignature(sig, sign(key, time, randomUUID(), 'POST', path, body)), false);
  assert.equal(validWorkerSignature(sig, sign(key, '1796715347250', id, 'POST', path, body)), false);
  assert.equal(validWorkerSignature('not-a-signature', sig), false);
});

test('the login schema accepts OTP on both retailers and does not permit mixed authentication inputs', () => {
  for (const retailer of ['shufersal', 'rami_levy']) {
    assert.equal(StoreLoginSchema.safeParse({ retailer, code: '314159' }).success, true);
    assert.equal(StoreLoginSchema.safeParse({ retailer, code: 'not-a-code' }).success, false);
  }
  const credentials = { retailer: 'shufersal', username: 'fixture@example.invalid', password: 'fixture' };
  assert.equal(StoreLoginSchema.safeParse(credentials).success, true);
  assert.equal(StoreLoginSchema.safeParse({ ...credentials, code: '314159' }).success, false);
});

test('browser failure classification exposes only a fixed label', () => {
  assert.equal(checkoutFailureReason(new Error('Cannot find module secret/browsers.json')), 'browser-manifest-missing');
  assert.equal(checkoutFailureReason(new Error('error while loading shared libraries: secret')), 'browser-system-dependencies');
  assert.equal(checkoutFailureReason(new Error('net::ERR_PROXY_CONNECTION_FAILED user:secret')), 'network-proxy');
  assert.equal(checkoutFailureReason(new Error('a Playwright call containing a private field')), 'unexpected');
});
