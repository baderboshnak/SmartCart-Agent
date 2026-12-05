import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertUserQuote } from '@/lib/shopping/request-items';

test('userQuote errors tell the agent what to do instead of retrying blindly', () => {
  const message = 'ערב בר טאקו ל-6. אחד טבעוני';
  assert.equal(assertUserQuote(message, ' אחד טבעוני ', 'Changing requirements'), 'אחד טבעוני');
  assert.throws(() => assertUserQuote(message, undefined, 'Changing requirements'), /do not make it/u);
  assert.throws(() => assertUserQuote(message, 'ללא גלוטן', 'Changing requirements'), /"ללא גלוטן" is not in the user's latest message/u);
});

test('a headcount from the request a choice answers ("pizza for 7" → "homemade") stays explicit', async () => {
  const { validateRecipePlan } = await import('@/lib/shopping/request-items');
  const plan = {
    requestText: 'פיצה ביתית מאפס', dish: 'פיצה ביתית', servings: 7, servingsSource: 'EXPLICIT' as const,
    ingredients: [{ name: 'קמח', coreSearchTerm: 'קמח', quantity: { amount: 1, unit: 'kg' } }]
  };
  assert.throws(() => validateRecipePlan(plan, 'פיצה ביתית מאפס'), /ASSUMED/u);
  assert.equal(validateRecipePlan(plan, 'פיצה ביתית מאפס', [], 'רוצה פיצה ל 7').plan.servings, 7);
  assert.throws(() => validateRecipePlan({ ...plan, servings: 8 }, 'פיצה ביתית מאפס', [], 'רוצה פיצה ל 7'), /ASSUMED/u);
});

test('one package for a request with no amount ("רוצה שוקולד") is the default, not an invented quantity', async () => {
  const { validateDirectItems } = await import('@/lib/shopping/request-items');
  const item = (quantity: { amount: number; unit: string }) => ({
    requestText: 'רוצה שוקולד',
    items: [{ sourceText: 'שוקולד', product: 'שוקולד', coreSearchTerm: 'שוקולד', searchTerms: [], constraintEvidence: [], quantity }]
  });
  for (const unit of ['units', 'pack', 'bag']) {
    assert.equal(validateDirectItems(item({ amount: 1, unit }), 'רוצה שוקולד')[0].quantity.amount, 0);
  }
  assert.throws(() => validateDirectItems(item({ amount: 3, unit: 'units' }), 'רוצה שוקולד'), /quantity that wasn't specified/u);
  const two = item({ amount: 2, unit: 'units' });
  two.requestText = 'רוצה 2 שוקולד';
  two.items[0].sourceText = '2 שוקולד';
  assert.equal(validateDirectItems(two, 'רוצה 2 שוקולד')[0].quantity.amount, 2);
});
