import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { withDeadline } from '@/lib/shared/deadline';

/** A request that only ends when its signal says so, like a store website that stopped answering. */
const stalled = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

test('a stalled request ends at its limit even when memory is cleaned up in between', async () => {
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc') as () => void;
  const cleaning = setInterval(collect, 10);
  try {
    const started = Date.now();
    await assert.rejects(withDeadline(150, new AbortController().signal, stalled), { name: 'TimeoutError' });
    await assert.rejects(withDeadline(5_000, AbortSignal.timeout(150), stalled), { name: 'TimeoutError' });
    // Work that ignores its signal cannot hold the caller either.
    await assert.rejects(withDeadline(150, undefined, () => new Promise(() => {})), { name: 'TimeoutError' });
    assert.ok(Date.now() - started < 3_000);
  } finally {
    clearInterval(cleaning);
  }
});

test('an answer in time is returned, and a cancelled caller stops the work at once', async () => {
  assert.equal(await withDeadline(1_000, undefined, async () => 'answer'), 'answer');
  const caller = new AbortController();
  let stopped = false;
  const work = withDeadline(5_000, caller.signal, signal => {
    signal.addEventListener('abort', () => { stopped = true; });
    return stalled(signal);
  });
  caller.abort(new Error('customer left'));
  await assert.rejects(work, /customer left/u);
  assert.equal(stopped, true);
});
