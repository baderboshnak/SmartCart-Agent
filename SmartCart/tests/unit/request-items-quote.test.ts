import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertUserQuote } from '@/lib/shopping/request-items';

test('userQuote errors tell the agent what to do instead of retrying blindly', () => {
  const message = 'ערב בר טאקו ל-6. אחד טבעוני';
  assert.equal(assertUserQuote(message, ' אחד טבעוני ', 'Changing requirements'), 'אחד טבעוני');
  assert.throws(() => assertUserQuote(message, undefined, 'Changing requirements'), /do not make it/u);
  assert.throws(() => assertUserQuote(message, 'ללא גלוטן', 'Changing requirements'), /"ללא גלוטן" is not in the user's latest message/u);
});
