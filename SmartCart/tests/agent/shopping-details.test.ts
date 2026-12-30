import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runShoppingAgent } from '@/lib/agent/agent';
import { detailsQuestion, readDetails } from '@/lib/agent/shopping-details';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { createSession, getSession } from '@/lib/db/sessions.repository';
import { listShoppingMemory, saveShoppingMemory } from '@/lib/db/shopping-memory.repository';
import { formAnswer } from '@/lib/shared/question-form';
import { fixtureDb } from '../evaluation/fixture-db';
import { cartItem } from '../helpers/fixtures';
import { createFakeMatcher, functionCallTurn, lastToolResponses, scriptedModel, textTurn } from '../helpers/fake-models';

const request = 'אני רוצה לעשות פיצה';
const homemade = { title: 'פיצה עם בצק ביתי', description: 'בצק מקמח ושמרים, רוטב עגבניות ומוצרלה' };
const PANTRY = [
  ['קמח', 'קמח לבן רמי לוי 1 ק"ג'], ['שמרים', 'שמרים יבשים בוואקום מיימונס 125 גרם'],
  ['רוטב עגבניות', "רוטב עגבניות 22BX 100 ג' יכין"], ['מוצרלה', 'גבינת מוצרלה מגורדת 200 גרם יורו']
] as const;
const names = PANTRY.map(([term]) => term);
const products = PANTRY.map(([, product]) => product);

const offer = functionCallTurn([{ name: 'offerShoppingChoices', args: { requestText: request, topic: 'pizza', kind: 'recipe' } }]);
const plan = (ingredients: readonly string[] = names) => functionCallTurn([{ name: 'addRecipe', args: { requestText: request, recipe: {
  dish: 'פיצה', servings: 4, servingsSource: 'ASSUMED',
  ingredients: ingredients.map(name => ({ name, coreSearchTerm: name, quantity: { amount: 1, unit: 'pack' } }))
} } }]);
const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
const done = textTurn('הרשימה מוכנה.');

async function pizzaFixture(savedIngredients = false, savedChoice = true) {
  const { db } = fixtureDb([]);
  const { session } = await createSession(db);
  if (savedChoice) await saveShoppingMemory(db, session._id, { type: 'choice', topic: 'pizza', kind: 'recipe', choice: { ...homemade,
    ...(savedIngredients ? { ingredients: names.map(name => ({ name, searchTerms: [name] })) } : {}) } });
  for (const [topic, product] of PANTRY) await saveShoppingMemory(db, session._id, {
    type: 'pantry', topic, product, terms: [topic], source: 'purchase', confirmedFor: null, recordedAt: '2026-12-01T00:00:00.000Z', inStock: true
  });
  const matcher = createFakeMatcher();
  return {
    db, session,
    async send(message: string, model: ReturnType<typeof scriptedModel>) {
      const { message: reply, status } = await runShoppingAgent({ db, sessionId: session._id, message, model, language: 'he',
        matcher: { callModel: matcher.callModel, model: 'fixture-matcher' }, emit: () => {}, signal: new AbortController().signal });
      return { reply, status, items: (await getCart(db, session._id))!.items.map(item => item.product) };
    }
  };
}

async function putInCart({ db, session }: Awaited<ReturnType<typeof pizzaFixture>>, product: string) {
  const cart = await getOrCreateCart(db, session._id);
  await saveCart(db, session._id, cart.revision, mutableFields({ ...cart, items: [cartItem({ product, searchTerms: [product], quantity: { amount: 1, unit: 'pack' } })] }));
}

test('every remembered pizza ingredient is asked about in one message and one answer finishes the list', async () => {
  const fixture = await pizzaFixture();
  await fixture.send(request, scriptedModel([offer]));
  const asked = await fixture.send('אותה בחירה', scriptedModel([plan()]));
  assert.equal(asked.status, 'clarification');
  assert.deepEqual(asked.reply.form?.checklist?.items, products);
  for (const product of products) assert.ok(asked.reply.content.includes(product), 'the text names every product, for voice');
  assert.deepEqual(asked.reply.options, ['יש לי הכול', 'לקנות הכול']);
  assert.deepEqual(asked.items, []);

  const answer = formAnswer(asked.reply.form!, {}, new Set(products.slice(0, 2)));
  const finished = await fixture.send(answer, scriptedModel([plan(), optimize, done]));
  assert.notEqual(finished.status, 'clarification');
  assert.deepEqual(finished.items, ['רוטב עגבניות', 'מוצרלה']);
  const saved = (await listShoppingMemory(fixture.db, fixture.session._id)).find(entry => entry.type === 'choice');
  assert.deepEqual(saved?.type === 'choice' && saved.choice.ingredients?.map(entry => entry.name), names, 'home ingredients are kept for next time');
});

test('a known recipe asks about the last choice, the products at home and the cart in a single message', async () => {
  const fixture = await pizzaFixture(true);
  await putInCart(fixture, 'מוצרלה');
  const { reply } = await fixture.send(request, scriptedModel([offer]));
  assert.deepEqual(reply.form?.groups.map(group => group.id), ['repeat', 'cart']);
  assert.deepEqual(reply.form?.checklist?.items, products);
  const [repeat, cart] = reply.form!.groups;
  const answer = formAnswer(reply.form!, { repeat: repeat!.options[0], cart: cart!.options[1] }, new Set([products[0]]));
  const finished = await fixture.send(answer, scriptedModel([plan(), optimize, done]));
  assert.notEqual(finished.status, 'clarification');
  assert.deepEqual(finished.items, ['שמרים', 'רוטב עגבניות', 'מוצרלה'], 'the new list replaced the old cart');
});

test('answering the saved recipe alone leaves the pantry checklist open', async () => {
  const fixture = await pizzaFixture(true);
  const first = await fixture.send(request, scriptedModel([offer]));
  assert.deepEqual(first.reply.form?.checklist?.items, products);
  const second = await fixture.send('אותה בחירה', scriptedModel([plan()]));
  assert.deepEqual(second.reply.form?.checklist?.items, products);
  assert.deepEqual(second.items, []);
  const finished = await fixture.send('לקנות הכול', scriptedModel([plan(), optimize, done]));
  assert.deepEqual(finished.items, names);
});

test('choosing something different in the combined message offers other options and buys nothing', async () => {
  const fixture = await pizzaFixture(true);
  const { reply } = await fixture.send(request, scriptedModel([offer]));
  const answer = formAnswer(reply.form!, { repeat: reply.form!.groups[0]!.options[1] }, new Set());
  const other = await fixture.send(answer, scriptedModel([functionCallTurn([{ name: 'offerShoppingChoices', args: {
    requestText: request, topic: 'pizza', kind: 'recipe', options: [{ title: 'בצק מוכן', description: 'בצק קנוי' }, { title: 'פיצה על פיתה', description: 'עם פיתות' }]
  } }])]));
  assert.deepEqual(other.reply.options, ['בצק מוכן', 'פיצה על פיתה']);
  assert.deepEqual(other.items, []);
  const chosen = await fixture.send('בצק מוכן', scriptedModel([plan(['בצק פיצה', 'מוצרלה'])]));
  assert.match(chosen.reply.content, /מוצרלה/u, 'the other dish still asks about what is at home');
});

const readyDough = { title: 'בצק מוכן', description: 'בצק קנוי עם רוטב', ingredients: ['בצק פיצה', 'רוטב עגבניות', 'מוצרלה'] };
const pita = { title: 'פיצה על פיתה', description: 'עם פיתות', ingredients: ['פיתות', 'מוצרלה'] };
const offerOptions = (options: unknown[] = [readyDough, pita]) => functionCallTurn([{ name: 'offerShoppingChoices', args: {
  requestText: request, topic: 'pizza', kind: 'recipe', options } }]);
const memoryOf = async ({ db, session }: Awaited<ReturnType<typeof pizzaFixture>>, topic: string) =>
  (await listShoppingMemory(db, session._id)).find(entry => entry.type === 'pantry' && entry.topic === topic);

test('the last pizza, other pizzas and the products at home are asked about once, whichever pizza is picked', async () => {
  const fixture = await pizzaFixture(true);
  const { reply } = await fixture.send(request, scriptedModel([offerOptions()]));
  const [group] = reply.form!.groups;
  assert.deepEqual(group, { id: 'repeat', options: ['אותה בחירה', readyDough.title, pita.title, 'הציעו אפשרויות אחרות'] });
  assert.deepEqual(reply.form!.checklist?.perOption, [products, products.slice(2), products.slice(3), []]);

  const answer = formAnswer(reply.form!, { repeat: readyDough.title }, new Set([products[3]]));
  assert.ok(!answer.includes(products[0]), 'products the picked pizza does not use are left out');
  const finished = await fixture.send(answer, scriptedModel([
    turn => {
      assert.match(turn.systemInstruction, /Current shopping choice[\s\S]+בצק קנוי עם רוטב/u);
      return plan(['בצק פיצה', 'רוטב עגבניות', 'מוצרלה', 'שמרים']);
    }, optimize, done]));
  assert.notEqual(finished.status, 'clarification', 'nothing is asked a second time');
  assert.deepEqual(finished.items, ['בצק פיצה', 'רוטב עגבניות', 'שמרים']);

  const saved = async (topic: string) => { const entry = await memoryOf(fixture, topic); return entry?.type === 'pantry' && entry.inStock; };
  assert.equal(await saved('רוטב עגבניות'), false, 'a product to buy is no longer assumed to be at home');
  assert.equal(await saved('מוצרלה'), true);
  assert.equal(await saved('קמח'), true, 'a product that was not relevant stays as it was');
});

test('after asking for other pizzas, answered products are not asked about again', async () => {
  const fixture = await pizzaFixture(true);
  const { reply } = await fixture.send(request, scriptedModel([offer]));
  assert.deepEqual(reply.form!.checklist?.perOption, [products, []]);
  // Older open tabs still send the whole checklist with this answer.
  await fixture.send(`הציעו אפשרויות אחרות\nיש בבית: ${products[3]}`, scriptedModel([offerOptions()]));
  const pending = (await getSession(fixture.db, fixture.session._id))!.pendingClarification!;
  assert.deepEqual(pending.form?.groups, [{ id: 'choice', options: [readyDough.title, pita.title] }]);
  assert.deepEqual(pending.form?.checklist?.items, [products[2]]);
  const finished = await fixture.send(formAnswer(pending.form!, { choice: readyDough.title }, new Set()),
    scriptedModel([plan(readyDough.ingredients), optimize, done]));
  assert.notEqual(finished.status, 'clarification');
  assert.deepEqual(finished.items, ['בצק פיצה', 'רוטב עגבניות']);
});

test('a first pizza asks for the method, the products at home and the cart together', async () => {
  const fixture = await pizzaFixture(false, false);
  await putInCart(fixture, 'מוצרלה');
  const { reply } = await fixture.send(request, scriptedModel([offerOptions()]));
  assert.deepEqual(reply.form?.groups.map(group => group.id), ['choice', 'cart']);
  assert.deepEqual(reply.form?.checklist?.items, products.slice(2));
  const open = await fixture.send('יש לי מוצרלה', scriptedModel([
    turn => {
      assert.match(turn.systemInstruction, /"choices":\[\{"number":1,"title":"בצק מוכן"\}/u);
      return functionCallTurn([{ name: 'answerShoppingQuestions', args: { atHome: [2], cart: 'replace' } }]);
    },
    turn => {
      assert.match(JSON.stringify(lastToolResponses(turn)), /has not picked an option/u);
      return offerOptions();
    }
  ]));
  assert.equal(open.reply.form, undefined, 'only the pizza is still open');
  assert.deepEqual(open.reply.options, [readyDough.title, pita.title]);
  const finished = await fixture.send('השנייה', scriptedModel([plan(pita.ingredients), optimize, done]));
  assert.notEqual(finished.status, 'clarification');
  assert.deepEqual(finished.items, ['פיתות'], 'the new list replaced the old cart');
});

test('a spoken answer in free words settles every question in the same turn', async () => {
  const fixture = await pizzaFixture(true);
  await putInCart(fixture, 'מוצרלה');
  await fixture.send(request, scriptedModel([offer]));
  const { items, status } = await fixture.send('כן אותו דבר, יש לי קמח ושמרים, תוסיף לסל שלי', scriptedModel([
    turn => {
      assert.ok(turn.tools.some(tool => tool.name === 'answerShoppingQuestions'));
      assert.match(turn.systemInstruction, /Questions waiting for an answer[\s\S]+"number":4/u);
      return functionCallTurn([{ name: 'answerShoppingQuestions', args: { atHome: [1, 2], cart: 'append', choice: 1 } }]);
    },
    turn => {
      assert.equal(lastToolResponses(turn)[0]?.response.ok, true, JSON.stringify(lastToolResponses(turn)));
      assert.match(turn.systemInstruction, /Request awaiting clarification/u);
      assert.doesNotMatch(turn.systemInstruction, /Questions waiting for an answer/u);
      return plan();
    }, optimize, done
  ]));
  assert.notEqual(status, 'clarification');
  assert.ok(items.includes('רוטב עגבניות') && !items.includes('קמח') && !items.includes('שמרים'));
});

test('an unrelated request after the combined question is handled as a new request', async () => {
  const fixture = await pizzaFixture(true);
  await fixture.send(request, scriptedModel([offer]));
  const { items } = await fixture.send('תוסיף חלב', scriptedModel([functionCallTurn([{ name: 'addItems', args: {
    requestText: 'תוסיף חלב', items: [{ product: 'חלב', sourceText: 'חלב', coreSearchTerm: 'חלב', quantity: { amount: 0, unit: 'unspecified' } }]
  } }]), optimize, done]));
  assert.deepEqual(items, ['חלב']);
  assert.equal((await getSession(fixture.db, fixture.session._id))?.pendingClarification, null);
});

test('submitted forms are read back exactly in every language', () => {
  const flow = { sourceMessageId: 'original' };
  const pantry = [{ topic: 'a', product: 'Flour, white 1 kg' }, { topic: 'b', product: 'Flour' }, { topic: 'c', product: 'שמרים' }];
  for (const language of ['en', 'he', 'ar', 'ru'] as const) {
    const pending = detailsQuestion(language, { flow, pantry, cartVersion: 3 });
    const read = (text: string) => readDetails(pending, text, text.toLowerCase(), false, false);
    const cart = pending.form!.groups[0]!.options;
    assert.deepEqual(read(formAnswer(pending.form!, { cart: cart[0] }, new Set(['Flour', 'שמרים']))), { atHome: [1, 2], cart: 'append' });
    assert.deepEqual(read(formAnswer(pending.form!, { cart: cart[2] }, new Set())), { atHome: [], cart: 'keep' });
    assert.equal(read('1'), undefined, 'a bare number is ambiguous');
    const simple = detailsQuestion(language, { flow, pantry });
    assert.deepEqual(readDetails(simple, simple.options[0]!, simple.options[0]!.toLowerCase(), false, false), { atHome: [0, 1, 2] });
    assert.deepEqual(readDetails(simple, simple.options[1]!, simple.options[1]!.toLowerCase(), false, false), { atHome: [] });
  }
  const single = detailsQuestion('en', { flow, pantry: pantry.slice(0, 1) });
  assert.equal(single.form, undefined);
  assert.deepEqual(single.options, ['Use what I have', 'Add it to my shopping list']);
});
