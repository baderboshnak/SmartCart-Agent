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
  assert.equal(validateRecipePlan(plan, 'פיצה ביתית מאפס').plan.servingsSource, 'ASSUMED');
  const answered = validateRecipePlan(plan, 'פיצה ביתית מאפס', [], 'רוצה פיצה ל 7').plan;
  assert.deepEqual([answered.servings, answered.servingsSource], [7, 'EXPLICIT']);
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

test('a list is accepted at once when only a quote mark or the tag of a stated percentage is off', async () => {
  const { validateDirectItems } = await import('@/lib/shopping/request-items');
  const message = 'תוסיף לסל 2 ליטר חלב 3%, קוטג׳ 5% ולחם אחיד';
  const one = { amount: 1, unit: 'unspecified' };
  const items = validateDirectItems({
    requestText: "2 ליטר חלב 3%, קוטג' 5% ולחם אחיד",
    items: [
      { sourceText: '2 ליטר חלב 3%', product: 'חלב 3%', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'l' } },
      { sourceText: "קוטג' 5%", product: "קוטג'", coreSearchTerm: 'קוטג', quantity: one },
      { sourceText: 'לחם אחיד', product: 'לחם אחיד', coreSearchTerm: 'לחם אחיד', quantity: one }
    ]
  }, message);
  assert.deepEqual(items.map(item => item.product), ['חלב', 'קוטג׳', 'לחם אחיד']);
  assert.deepEqual(items.map(item => item.requirements), [['3%'], ['5%'], []]);
});

test('a stated qualifier marked as optional is still refused', async () => {
  const { validateDirectItems } = await import('@/lib/shopping/request-items');
  assert.throws(() => validateDirectItems({
    requestText: 'חלב 3%',
    items: [{ sourceText: 'חלב 3%', product: 'חלב', coreSearchTerm: 'חלב', quantity: { amount: 0, unit: 'unspecified' },
      constraintEvidence: [{ type: 'PREFERENCE', kind: 'OTHER', sourceText: '3%' }] }]
  }, 'חלב 3%'), /as a requirement/u);
});
