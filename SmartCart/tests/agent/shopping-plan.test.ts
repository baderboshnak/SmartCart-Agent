import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runShoppingAgent } from '@/lib/agent/agent';
import type { AgentEvent } from '@/lib/agent/events';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { createSession } from '@/lib/db/sessions.repository';
import { saveShoppingMemory } from '@/lib/db/shopping-memory.repository';
import { readShoppingChoice } from '@/lib/agent/shopping-choices';
import { AddItemsInputSchema } from '@/lib/agent/schemas';
import { validateDirectItems } from '@/lib/shopping/request-items';
import { fixtureDb } from '../evaluation/fixture-db';
import { fixtureCatalog } from '../evaluation/scenario-data';
import { cartItem } from '../helpers/fixtures';
import { createFakeMatcher, functionCallTurn, lastToolResponses, scriptedModel, textTurn } from '../helpers/fake-models';

const drinksRequest = 'תוסיף שתייה להופעה עבור 10 אנשים, זה לא משנה איזה.';
const guessedDrinks = { name: 'addItems', args: { requestText: drinksRequest, items: [{
  sourceText: 'שתייה להופעה עבור 10 אנשים, זה לא משנה איזה.', product: 'שתייה', coreSearchTerm: 'שתייה קלה',
  quantity: { amount: 10, unit: 'bottle' }
}] } };

async function shoppingFixture(term?: string) {
  const { db } = fixtureDb(term ? fixtureCatalog().filter(offer => offer.name.startsWith(term + ' ')) : []);
  const { session } = await createSession(db);
  const events: AgentEvent[] = [];
  const matcher = createFakeMatcher({ identity: (product, candidate) => candidate.name.startsWith(product + ' ') });
  return {
    db, session, events,
    async send(message: string, model: ReturnType<typeof scriptedModel>) {
      const result = await runShoppingAgent({ db, sessionId: session._id, message, model,
        matcher: { callModel: matcher.callModel, model: 'fixture-matcher' },
        emit: event => events.push(event), signal: new AbortController().signal });
      return { result, cart: (await getCart(db, session._id))! };
    }
  };
}

const unspecified = { unit: 'unspecified', amount: 0 };
const grocery = (product: string, sourceText = product, quantity = unspecified) =>
  ({ product, coreSearchTerm: product, sourceText, quantity });
const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);

test('a third extraction after two different errors preserves both dietary requirements', async () => {
  const fixture = await shoppingFixture();
  const requestText = 'תוסיף לחם ללא גלוטן וחלב ללא לקטוז';
  // No constraintEvidence at all: the stated requirements are kept anyway.
  const add = (copied: boolean, liters: boolean) => functionCallTurn([{ name: 'addItems', args: {
    requestText, items: ['לחם ללא גלוטן', 'חלב ללא לקטוז'].map((sourceText, index) => ({
      ...grocery(sourceText, copied ? sourceText : sourceText.replace('ללא', 'בלי'), liters && index ? { amount: 1, unit: 'l' } : unspecified),
      coreSearchTerm: index ? 'חלב' : 'לחם', constraintEvidence: []
    }))
  } }]);
  const { cart, result } = await fixture.send(requestText, scriptedModel([
    add(false, true), add(true, true), request => {
      assert.ok(request.tools.some(tool => tool.name === 'addItems'));
      return add(true, false);
    }, optimize, textTurn('עדכנתי את הרשימה.')
  ]));
  assert.equal(result.status, 'completed');
  assert.deepEqual(cart.items.map(item => item.requirements), [['ללא גלוטן'], ['ללא לקטוז']]);
  assert.deepEqual(cart.items.map(item => item.quantity), [unspecified, unspecified]);
});

test('Hebrew cart dictation, repeated spaces and construct forms still validate quantities', async () => {
  const fixture = await shoppingFixture();
  const requestText = 'תוסיף לעגנה חלב, אורז וחבילת פסטה';
  const items = [grocery('חלב'), grocery('אורז'), grocery('פסטה', 'חבילת פסטה', { amount: 1, unit: 'pack' })];
  const { cart } = await fixture.send('תוסיף  לעגנה חלב, אורז וחבילת  פסטה', scriptedModel([
    functionCallTurn([{ name: 'addItems', args: { requestText, items } }]), optimize, textTurn('הרשימה עודכנה.')
  ]));
  assert.deepEqual(cart.items.map(item => item.product), ['חלב', 'אורז', 'פסטה']);
  assert.deepEqual(cart.items[2]?.quantity, { amount: 1, unit: 'pack' });
  assert.throws(() => validateDirectItems({ requestText, items: items.slice(1) }, requestText), /unassigned/u);
});

test('named lists can exceed 300 characters and 20 lines without becoming a recipe', () => {
  const items = Array.from({ length: 24 }, (_, index) =>
    grocery('מים מינרליים', `${index + 1} בקבוקי מים מינרליים`, { unit: 'bottle', amount: index + 1 }));
  const requestText = items.map(item => item.sourceText).join(', ');
  assert.ok(requestText.length > 300);
  const args = AddItemsInputSchema.parse({ requestText, items });
  const result = validateDirectItems(args, requestText);
  assert.equal(result.length, 24);
  assert.equal(result[23]?.quantity.amount, 24);
  assert.equal(AddItemsInputSchema.safeParse({ requestText: 'x'.repeat(2001), items }).success, false);
});

test('a family list keeps its quantities, ignores only separate shopping instructions and requires budget evidence', () => {
  const budget = 'בתקציב של 350 שקל';
  const requestText = `אני צריך לעשות קניות למשפחה של 5 אנשים לשבוע ${budget}. תוסיף 4 קופסאות טונה ו־2 בקבוקי מים. תמצא את האפשרות הכי זולה, תשמור על הכמויות ותנסה לקנות הכל מאותה חנות. אם התקציב לא מספיק, תגיד לי בכמה חרגתי ותציע חלופות.`;
  const items = [grocery('טונה', '4 קופסאות טונה', { amount: 4, unit: 'can' }),
    grocery('מים', '2 בקבוקי מים', { amount: 2, unit: 'bottle' })];
  const validated = validateDirectItems({ requestText, items }, requestText, [budget]);
  assert.deepEqual(validated.map(item => item.quantity), [{ amount: 4, unit: 'pack' }, { amount: 2, unit: 'bottle' }]);
  assert.throws(() => validateDirectItems({ requestText, items }, requestText), /unassigned/u);
  const extra = requestText + ' תוסיף גם לחם ללא גלוטן.';
  assert.throws(() => validateDirectItems({ requestText: extra, items }, extra, [budget]));
});

test('a spoken request for alternatives overrides the saved pizza choice', async () => {
  const fixture = await shoppingFixture();
  const choice = { title: 'בצק ביתי', description: 'מכינים את הבצק בבית' };
  const topic = 'pizza';
  const kind = 'recipe' as const;
  const requestText = 'אני רוצה לעשות פיצה';
  await saveShoppingMemory(fixture.db, fixture.session._id, { type: 'choice', topic, kind, choice });
  const offer = (text: string, options?: typeof choice[]) => functionCallTurn([{
    name: 'offerShoppingChoices', args: { topic, kind, requestText: text, options }
  }]);
  const first = await fixture.send(requestText, scriptedModel([offer(requestText)]));
  assert.equal(first.result.message.options?.[0], 'אותה בחירה');
  const menu = { topic, kind, requestText, sourceMessageId: 'original', differentButton: 'הציעו אפשרויות אחרות',
    options: [{ ...choice, button: 'אותה בחירה' }] };
  for (const answer of ['תציע לי אפשרויות אחרות', 'אפשריות אחרות', 'אפשרויות אחרות', 'עוד אופציות']) {
    assert.equal(readShoppingChoice(menu, answer, false, false)?.selection, null, answer);
  }
  assert.equal(readShoppingChoice(menu, 'תוסיף חלב', false, false), null);
  const answer = 'תציע לי אפשרויות נוספות';
  const options = [{ title: 'בצק מוכן', description: 'עם בסיס מוכן' }, { title: 'פיצה על פיתה', description: 'עם פיתות' }];
  const second = await fixture.send(answer, scriptedModel([offer(requestText + ' ' + answer, options)]));
  assert.deepEqual(second.result.message.options, options.map(option => option.title));
  assert.equal(second.cart.items.length, 0);
});

test('failed weekly replacement cannot change the old budget or present the old cart as the new plan', async () => {
  const fixture = await shoppingFixture();
  const original = await getOrCreateCart(fixture.db, fixture.session._id);
  const saved = await saveCart(fixture.db, fixture.session._id, original.revision, mutableFields({ ...original,
    items: [cartItem({ product: 'חלב', searchTerms: ['חלב'], quantity: { amount: 1, unit: 'l' } })], budget: { amountIls: 50, exclusive: false } }));
  const requestText = 'תבנה לי סל קניות לשבוע בתקציב של 200 שקל';
  const plan = (invalid = false) => functionCallTurn([{ name: 'addRecipe', args: { requestText, recipe: {
    dish: 'קניות לשבוע', servings: 1, servingsSource: 'ASSUMED', ingredients: [
      { name: 'חלב', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'l' }, requirements: invalid ? ['3%'] : [] },
      { name: 'אורז', coreSearchTerm: 'אורז', quantity: { amount: 1, unit: 'kg' } }
    ]
  } } }]);
  const prompt = await fixture.send(requestText, scriptedModel([plan()]));
  assert.ok(prompt.result.message.options?.includes('להחליף בסל חדש'), prompt.result.message.content);
  const budget = functionCallTurn([{ name: 'setBudget', args: { userQuote: 'בתקציב של 200 שקל', budgetIls: 200 } }]);
  const failed = await fixture.send('להחליף בסל חדש', scriptedModel([
    request => {
      assert.ok(!request.tools.some(tool => tool.name === 'clearCart'));
      return functionCallTurn([{ name: 'clearCart', args: { userQuote: 'להחליף בסל חדש' } }]);
    },
    request => {
      assert.match(String(lastToolResponses(request)[0]?.response.error), /replaces it automatically/u);
      return plan(true);
    },
    budget, textTurn('הסל מוכן!')
  ]));
  assert.equal(failed.cart.revision, saved.revision);
  assert.equal(failed.cart.budget?.amountIls, 50);
  assert.match(failed.result.message.content, /הרשימה הקודמת/u);
  assert.doesNotMatch(failed.result.message.content, /הסל מוכן/u);
  const retry = await fixture.send('להחליף בסל חדש', scriptedModel([plan(), optimize, textTurn('הרשימה הוחלפה.')]));
  assert.deepEqual(retry.cart.items.map(item => item.product), ['חלב', 'אורז']);
  assert.equal(retry.cart.budget?.amountIls, 200);
});

test('an unverified suggested budget is removed without losing the actual budget question', async () => {
  const fixture = await shoppingFixture();
  const model = scriptedModel([textTurn('התקציב של 5 שקלים נמוך. אפשר להגדיל את התקציב (למשל, 250 שקלים או יותר)?')]);
  const { result } = await fixture.send('תבנה לי סל לשבוע שלם ב־5 שקלים', model);
  assert.equal(result.message.content, 'התקציב של 5 שקלים נמוך. אפשר להגדיל את התקציב?');
  assert.equal(model.requests.length, 1);
});

test('a second unverified price cannot pass through the text-only repair', async () => {
  const fixture = await shoppingFixture();
  const model = scriptedModel([textTurn('המחיר הוא 99 שקלים.'), request => {
    assert.equal(request.toolMode, 'NONE');
    assert.equal(request.tools.length, 0);
    return textTurn('המחיר הוא 98 שקלים.');
  }]);
  const { result } = await fixture.send('כמה עולה החלב?', model);
  assert.equal(model.requests.length, 2);
  assert.doesNotMatch(result.message.content, /99|98/u);
});

test('setting a budget cannot hide a failed addition', async () => {
  const fixture = await shoppingFixture();
  const requestText = 'תוסיף חלב ללא לקטוז';
  const { result, cart } = await fixture.send(requestText + ' עד 50 שקל', scriptedModel([
    functionCallTurn([{ name: 'setBudget', args: { userQuote: 'עד 50 שקל', budgetIls: 50 } },
      { name: 'addItems', args: { requestText, items: [grocery('חלב ללא לקטוז', 'חלב ללא לקטוז', { amount: 3, unit: 'l' })] } }]),
    textTurn('הסל מוכן.')
  ]));
  assert.equal(cart.items.length, 0);
  assert.equal(result.message.kind, 'clarification');
  assert.match(result.message.content, /לא הצלחתי להוסיף/u);
});

test('a rejected direct purchase can recover through the existing shopping planner', async () => {
  const fixture = await shoppingFixture('מים');
  const model = scriptedModel([
    request => {
      assert.match(request.systemInstruction, /Shopping plans \(addRecipe\)/u);
      assert.match(request.tools.find(tool => tool.name === 'addRecipe')?.description ?? '', /occasion or delegated shopping choice/u);
      return functionCallTurn([guessedDrinks]);
    },
    request => {
      const [{ response }] = lastToolResponses(request);
      assert.equal(response.ok, false);
      assert.match(String(response.error), /switch to addRecipe/u);
      return functionCallTurn([{ name: 'addRecipe', args: {
        requestText: drinksRequest,
        recipe: { dish: 'שתייה להופעה', servings: 10, servingsSource: 'EXPLICIT', notes: 'הערכה של חצי ליטר לאדם.',
          ingredients: [{ name: 'מים', coreSearchTerm: 'מים', quantity: { amount: 5, unit: 'l' } }] }
      } }]);
    },
    () => functionCallTurn([{ name: 'optimizeBasket', args: {} }]),
    textTurn('הוספתי מים לתוכנית ל-10 אנשים. הכמות מבוססת על חצי ליטר לאדם.')
  ]);
  const { cart, result } = await fixture.send(drinksRequest, model);
  assert.equal(result.status, 'completed');
  assert.equal(cart.recipePlans[0]!.servings, 10);
  assert.equal(cart.items.length, 1);
  assert.deepEqual(cart.items[0]!.quantity, { amount: 5, unit: 'l' });
  assert.equal(cart.calculation?.status, 'COMPLETE');
  assert.equal(cart.calculation?.verification.passed, true);
});

test('planning for a group keeps the guest count, grocery quantity, and budget separate', async () => {
  const fixture = await shoppingFixture('קרקרים');
  const requestText = 'Choose snacks for 8 people under ₪60.';
  const model = scriptedModel([
    functionCallTurn([
      { name: 'setBudget', args: { userQuote: 'under ₪60', budgetIls: 60, budgetExclusive: true } },
      { name: 'addRecipe', args: { requestText: 'Choose snacks for 8 people', recipe: {
        dish: 'Snacks for the group', servings: 8, servingsSource: 'EXPLICIT', notes: 'About 60 g of crackers per person.',
        ingredients: [{ name: 'קרקרים', coreSearchTerm: 'קרקרים', quantity: { amount: 500, unit: 'g' } }]
      } } }
    ]),
    request => {
      assert.deepEqual(lastToolResponses(request).map(entry => entry.response.ok), [true, true]);
      return functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
    },
    textTurn('The snack plan is for eight people. I estimated about 60 grams of crackers per person.')
  ]);
  const { cart } = await fixture.send(requestText, model);
  assert.equal(cart.recipePlans[0]!.servings, 8);
  assert.deepEqual(cart.budget, { amountIls: 60, exclusive: true });
  assert.deepEqual(cart.items[0]!.quantity, { amount: 500, unit: 'g' });
  assert.equal(cart.calculation?.status, 'COMPLETE');
  assert.equal(cart.calculation?.verification.passed, true);
});

test('repeated rejected additions stop and preserve the earlier cart', async () => {
  const fixture = await shoppingFixture();
  const initial = await getOrCreateCart(fixture.db, fixture.session._id);
  const saved = await saveCart(fixture.db, fixture.session._id, initial.revision, mutableFields({ ...initial,
    items: [cartItem({ product: 'ביסלי', searchTerms: ['ביסלי'], quantity: { amount: 0, unit: 'unspecified' } })] }));
  const model = scriptedModel([
    functionCallTurn([guessedDrinks]),
    functionCallTurn([guessedDrinks]),
    request => {
      assert.match(String(lastToolResponses(request)[0]!.response.error), /disabled for this request/u);
      assert.ok(request.tools.some(tool => tool.name === 'addRecipe'));
      assert.ok(request.tools.every(tool => tool.name !== 'addItems'));
      return functionCallTurn([guessedDrinks]);
    }
  ]);
  const { cart, result } = await fixture.send(drinksRequest, model);
  assert.equal(result.status, 'limit_reached');
  assert.match(result.message.content, /לא הצלחתי להוסיף/u);
  assert.deepEqual(fixture.events.filter(event => event.type === 'tool.started').map(event => event.tool), ['addItems', 'addItems']);
  assert.equal(cart.revision, saved.revision);
  assert.deepEqual(cart.items.map(item => item.product), ['ביסלי']);
});
