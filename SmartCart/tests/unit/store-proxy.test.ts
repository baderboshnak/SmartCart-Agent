import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storeProxy } from '@/lib/checkout/browser';

test('the store proxy setting becomes a Playwright proxy, credentials kept apart', () => {
  assert.equal(storeProxy(''), undefined);
  assert.equal(storeProxy(undefined), undefined);
  assert.deepEqual(storeProxy('http://me:p%40ss@proxy.example:8080'), { server: 'http://proxy.example:8080', username: 'me', password: 'p@ss' });
  assert.deepEqual(storeProxy('socks5://proxy.example:1080'), { server: 'socks5://proxy.example:1080' });
});
