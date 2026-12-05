import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { cancelStoreSmsChallenge, serveSmsChallenge, submitStoreSmsCode } from '@/lib/checkout/sms-challenge';
import { StoreError } from '@/lib/checkout/types';
import { createTestDatabase, databaseSkipReason } from '../helpers/test-db';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test('a separate SMS request can submit a code to the original browser, retry, and finish linking', { skip: databaseSkipReason }, async () => {
  const { db, cleanup } = await createTestDatabase();
  const ready = deferred();
  const key = Buffer.alloc(32, 7);
  let saves = 0;
  const worker = serveSmsChallenge(db, 'shopper', key, {
    send: async () => {},
    ready: () => ready.resolve(),
    verify: async code => {
      if (code !== '314159') throw new StoreError('Incorrect code.', 'STORE_LOGIN_FAILED');
    },
    save: async () => { saves++; return async () => {}; }
  }, 20);
  worker.catch(error => ready.reject(error));
  try {
    await ready.promise;
    await assert.rejects(submitStoreSmsCode(db, 'different-shopper', key, '314159', undefined, 20), /expired/u);
    await assert.rejects(submitStoreSmsCode(db, 'shopper', key, '111111', undefined, 20), /did not accept/u);
    await submitStoreSmsCode(db, 'shopper', key, '314159', undefined, 20);
    await worker;
    assert.equal(saves, 1);
    const state = await db.collection('store_sms_challenges').findOne({});
    assert.equal(state?.status, 'linked');
    assert.equal(state?.attempt?.encryptedCode, undefined);
  } finally {
    await cancelStoreSmsChallenge(db, 'shopper');
    await worker.catch(() => {});
    await cleanup();
  }
});

test('cancelling while a code is being checked prevents the browser from linking the account', { skip: databaseSkipReason }, async () => {
  const { db, cleanup } = await createTestDatabase();
  const ready = deferred();
  const checked = deferred();
  const resume = deferred();
  const key = Buffer.alloc(32, 7);
  let saved = false;
  const worker = serveSmsChallenge(db, 'shopper', key, {
    send: async () => {},
    ready: () => ready.resolve(),
    verify: async () => { checked.resolve(); await resume.promise; },
    save: async () => { saved = true; return async () => {}; }
  }, 20);
  worker.catch(error => ready.reject(error));
  try {
    await ready.promise;
    const submission = assert.rejects(submitStoreSmsCode(db, 'shopper', key, '314159', undefined, 20), /expired/u);
    await Promise.race([checked.promise, delay(2_000).then(() => { throw new Error('Browser never received the code.'); })]);
    await cancelStoreSmsChallenge(db, 'shopper');
    resume.resolve();
    await Promise.all([submission, worker]);
    assert.equal(saved, false);
  } finally {
    resume.resolve();
    await cancelStoreSmsChallenge(db, 'shopper');
    await worker.catch(() => {});
    await cleanup();
  }
});
