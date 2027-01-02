import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { runShoppingAgent } from '@/lib/agent/agent';
import { promotionCopy, readPromotionAnswer } from '@/lib/agent/quantity-promotion';
import { getCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { createSession, getSession } from '@/lib/db/sessions.repository';
import { formAnswer } from '@/lib/shared/question-form';
import type { PromotionLookup } from '@/lib/shopping/basket-promotions';
import { shownBaskets } from '@/lib/shopping/optimizer';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, functionCallTurn, scriptedModel, textTurn } from '../helpers/fake-models';

const approve = promotionCopy.he.apply;
const keep = promotionCopy.he.keep;
const regularPrice = 10;
const products = ['ביצים', 'אורז'];
const keys = ['7290001201572', '7290001201573'];
const knownProducts: CatalogRecord[] = products.map((name, index) => ({
  _id: `rami_levy:1:1:039:${keys[index]}`,
  retailer: 'rami_levy', chainId: '1', subChainId: '1', storeId: '039', productCode: keys[index]!,
  name: name + (index ? ' 1 ק״ג' : ' 12 יחידות'), pricing: { listedPriceIls: regularPrice },
  package: { quantity: index ? 1 : 12, unit: index ? 'kg' : 'units', isWeighted: false }
}));
const addProducts = (indices: number[], count = 1) => {
  const items = indices.map(index => ({
    product: products[index]!, coreSearchTerm: products[index]!,
    sourceText: `${count} חבילות ${products[index]}`, quantity: { amount: count, unit: 'pack' }
  }));
  const requestText = items.map(item => item.sourceText).join(', ');
  return { requestText, call: functionCallTurn([{ name: 'addItems', args: { requestText, items } }]) };
};
const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
const comparison = functionCallTurn([{ name: 'compareBasketPromotions', args: {} }]);

async function shoppingFixture() {
  const { db } = fixtureDb(knownProducts);
  const { session } = await createSession(db);
  const matcher = createFakeMatcher({ identity: (product, candidate) => candidate.name.startsWith(product + ' ') });
  const checks: boolean[] = [];
  let price = 14;
  const promotionLookup: PromotionLookup = async (_db, basket, _signal, fresh) => {
    checks.push(fresh === true);
    return {
      store: 'Rami Levy · store 039',
      basis: 'website',
      products: new Map(basket.items.flatMap(line => line.products.map(product => [product.productId, {
        pricing: { listedPriceIls: regularPrice }, deals: [{ quantity: 2, totalIls: price, label: '2 for ' + price, limit: 1 }]
      }])))
    };
  };
  const send = async (message: string, model = scriptedModel([]), replyTo?: string) => {
    const reply = await runShoppingAgent({ db, sessionId: session._id, message, language: 'he', replyTo, model, promotionLookup,
      matcher: { callModel: matcher.callModel, model: 'fixture' }, signal: new AbortController().signal, emit: () => {} });
    return { ...reply, cart: (await getCart(db, session._id))!, modelTurns: model.requests.length };
  };
  const add = (indices = [0], count = 1) => {
    const { requestText, call } = addProducts(indices, count);
    return send('תוסיף ' + requestText, scriptedModel([call, optimize, textTurn('עדכנתי את הרשימה.')]));
  };
  return { db, session, checks, add, send, price: (amount: number) => { price = amount; } };
}

test('an automatic offer asks for approval and only changes the quantity after approval', async () => {
  const fixture = await shoppingFixture();
  const offered = await fixture.add();
  assert.equal(offered.status, 'clarification');
  assert.match(offered.message.content, /10\.00[\s\S]*14\.00[\s\S]*4\.00[\s\S]*לאשר/u);
  assert.deepEqual(offered.message.options, [approve, keep]);
  assert.deepEqual(offered.cart.items[0]?.quantity, { amount: 1, unit: 'pack' });
  assert.deepEqual(fixture.checks, [false]);
  const applied = await fixture.send(approve, undefined, offered.message.id);
  assert.equal(applied.status, 'completed');
  assert.equal(applied.modelTurns, 0);
  assert.equal(applied.cart.revision, offered.cart.revision + 1);
  assert.deepEqual(applied.cart.items[0]?.quantity, { amount: 2, unit: 'pack' });
  assert.equal(applied.cart.items[0]?.catalogProductCode, keys[0]);
  assert.equal(shownBaskets(applied.cart).parts[0]?.items[0]?.products[0]?.productId, knownProducts[0]!._id);
  assert.match(applied.message.content, /עדכנתי[\s\S]*14\.00[\s\S]*בקופת החנות/u);
  assert.deepEqual(fixture.checks, [false, true]);
  assert.equal((await getSession(fixture.db, fixture.session._id))?.pendingClarification, null);
});

test('an explicit promotion check shows the same approval and a rejection preserves the cart', async () => {
  const fixture = await shoppingFixture();
  const automatic = await fixture.add();
  const asked = await fixture.send('תבדוק מבצעי כמות', scriptedModel([comparison]));
  assert.deepEqual(asked.message.options, [approve, keep]);
  assert.equal(asked.cart.revision, automatic.cart.revision);
  const declined = await fixture.send('לא, תודה', undefined, asked.message.id);
  assert.equal(declined.modelTurns, 0);
  assert.equal(declined.cart.revision, asked.cart.revision);
  assert.match(declined.message.content, /השארתי את הכמויות/u);
  assert.equal((await getSession(fixture.db, fixture.session._id))?.pendingClarification, null);
  assert.deepEqual(fixture.checks, [false, false]);
});

test('an offer already shown is not brought up again, unless the customer asks or something new is found', async () => {
  const fixture = await shoppingFixture();
  const offered = await fixture.add([0]);
  await fixture.send('לא, תודה', undefined, offered.message.id);
  const later = await fixture.add([1]);
  assert.match(later.message.content, new RegExp(products[1]!, 'u'));
  assert.doesNotMatch(later.message.content, /\(1\)/u, 'only the new product is offered');
  assert.deepEqual(later.message.options, [approve, keep]);
  const asked = await fixture.send('תבדוק מבצעי כמות', scriptedModel([comparison]));
  assert.match(asked.message.content, /\(1\)[\s\S]*\(2\)/u, 'asking shows every offer');
});

test('multiple offers are presented together and only the selected quantities change', async () => {
  const fixture = await shoppingFixture();
  const offered = await fixture.add([0, 1]);
  assert.equal(offered.message.form?.checklist?.items.length, 2);
  assert.deepEqual(offered.message.options, [promotionCopy.he.all, keep]);
  const ambiguous = await fixture.send('כן');
  assert.equal(ambiguous.status, 'clarification');
  assert.equal(ambiguous.cart.revision, offered.cart.revision);
  const form = ambiguous.message.form!;
  const selected = form.checklist!.items[1]!;
  const applied = await fixture.send(formAnswer(form, {}, new Set([selected])), undefined, ambiguous.message.id);
  assert.equal(applied.modelTurns, 0);
  assert.deepEqual(applied.cart.items.map(item => item.quantity.amount), [1, 2]);
  assert.match(applied.message.content, /אורז/u);
  assert.doesNotMatch(applied.message.content, /ביצים/u);
});

test('an old button cannot approve a newly displayed offer for the same cart', async () => {
  const fixture = await shoppingFixture();
  const old = await fixture.add();
  const current = await fixture.send('בדיקת מבצעים', scriptedModel([comparison]));
  assert.notEqual(current.message.id, old.message.id);
  const clicked = await fixture.send(approve, undefined, old.message.id);
  assert.equal(clicked.status, 'clarification');
  assert.equal(clicked.cart.revision, current.cart.revision);
  assert.deepEqual(fixture.checks, [false, false]);
  const confirmed = await fixture.send('תאשר את המבצע');
  assert.equal(confirmed.cart.items[0]?.quantity.amount, 2);
});

test('a comparison does not run a quantity-changing sibling tool before approval', async () => {
  const fixture = await shoppingFixture();
  const automatic = await fixture.add();
  const message = 'תבדוק אם יש מבצע של 2';
  const checked = await fixture.send(message, scriptedModel([functionCallTurn([
    { name: 'compareBasketPromotions', args: {} },
    { name: 'setQuantity', args: { itemId: automatic.cart.items[0]!.id, userQuote: message, quantity: { amount: 2, unit: 'pack' } } }
  ])]));
  assert.equal(checked.status, 'clarification');
  assert.equal(checked.cart.revision, automatic.cart.revision);
  assert.equal(checked.cart.items[0]?.quantity.amount, 1);
  const wrongOrder = await fixture.send(message, scriptedModel([functionCallTurn([
    { name: 'setQuantity', args: { itemId: automatic.cart.items[0]!.id, userQuote: message, quantity: { amount: 2, unit: 'pack' } } },
    { name: 'compareBasketPromotions', args: {} }
  ])]));
  assert.equal(wrongOrder.status, 'clarification');
  assert.equal(wrongOrder.cart.revision, automatic.cart.revision);
});

test('asking about an offer never changes the quantity, including with Hebrew prefixes', async () => {
  for (const message of ['מה המבצע על 2 ביצים?', 'יש 2 ביצים במבצע?', 'ומבצעים על 2 ביצים?']) {
    const fixture = await shoppingFixture();
    const { cart } = await fixture.add();
    const asked = await fixture.send(message, scriptedModel([
      functionCallTurn([{ name: 'setQuantity', args: { itemId: cart.items[0]!.id, userQuote: '2 ביצים', quantity: { amount: 2, unit: 'pack' } } }]),
      comparison
    ]));
    assert.equal(asked.cart.items[0]?.quantity.amount, 1, message);
    assert.deepEqual(asked.message.options, [approve, keep], message);
  }
});

test('a quantity the customer states is applied while offers are also checked', async () => {
  for (const [message, userQuote] of [
    ['אני רוצה 3 חבילות ביצים ותבדוק מבצעים', 'אני רוצה 3 חבילות ביצים'],
    ['תשים 3 חבילות ביצים ותבדוק אם יש מבצע', 'תשים 3 חבילות ביצים'],
    ['I need 3 packs of eggs, and check for deals', 'I need 3 packs of eggs']
  ] as const) {
    const fixture = await shoppingFixture();
    const { cart } = await fixture.add();
    const changed = await fixture.send(message, scriptedModel([
      functionCallTurn([{ name: 'setQuantity', args: { itemId: cart.items[0]!.id, userQuote, quantity: { amount: 3, unit: 'pack' } } }]),
      optimize, textTurn('עדכנתי את הכמות.')
    ]));
    assert.equal(changed.cart.items[0]?.quantity.amount, 3, message);
  }
});

test('prices Gemini copies from an earlier answer do not replace the check of the real basket', async () => {
  const fixture = await shoppingFixture();
  await fixture.add();
  const asked = await fixture.send('בדיקת מבצעי כמות', scriptedModel([functionCallTurn([{ name: 'compareBasketPromotions', args: { example: {
    evidence: 'אפשרות בכמות גדולה יותר · 2 אריזות · 14.00 ₪ (7.00 ₪ לאריזה) · מחיר רגיל 20.00 ₪',
    product: 'ביצים 12 יחידות', count: 1, unitPriceIls: 10, bundleCount: 2, bundleIls: 14
  } } }])]));
  assert.equal(asked.status, 'clarification');
  assert.deepEqual(asked.message.options, [approve, keep]);
  const applied = await fixture.send(approve, undefined, asked.message.id);
  assert.equal(applied.cart.items[0]?.quantity.amount, 2);
});

test('prices the customer states are still compared as an example', async () => {
  const fixture = await shoppingFixture();
  const message = 'אחד ב-10 או 2 ב-14, 1 או 2?';
  const compared = await fixture.send(message, scriptedModel([functionCallTurn([{ name: 'compareBasketPromotions', args: { example: {
    evidence: message, product: 'קפה', count: 1, unitPriceIls: 10, bundleCount: 2, bundleIls: 14
  } } }])]));
  assert.equal(compared.status, 'completed');
  assert.match(compared.message.content, /קפה[\s\S]*14\.00/u);
});

test('a changed retailer price or cart requires a new approval', async () => {
  const fixture = await shoppingFixture();
  const offered = await fixture.add();
  fixture.price(15);
  const repriced = await fixture.send(approve, undefined, offered.message.id);
  assert.equal(repriced.cart.revision, offered.cart.revision);
  assert.match(repriced.message.content, /השתנו/u);
  assert.equal(repriced.status, 'clarification');
  assert.match(repriced.message.content, /15\.00/u);
  const newOffer = await fixture.send('בדיקת מבצעים', scriptedModel([comparison]));
  const edited = await saveCart(fixture.db, fixture.session._id, newOffer.cart.revision,
    mutableFields({ ...newOffer.cart, budget: { amountIls: 30, exclusive: false } }));
  const stale = await fixture.send(approve, undefined, newOffer.message.id);
  assert.equal(stale.cart.revision, edited.revision);
  assert.equal(stale.cart.items[0]?.quantity.amount, 1);
  assert.match(stale.message.content, /השתנו/u);
  assert.deepEqual(fixture.checks, [false, true, false]);
});

test('an approval that would cross the catalog budget does not change the cart', async () => {
  const fixture = await shoppingFixture();
  const { call, requestText } = addProducts([0]);
  const budget = functionCallTurn([{ name: 'setBudget', args: { budgetIls: 15, userQuote: 'עד 15 שקל' } }]);
  const offered = await fixture.send(`תוסיף ${requestText}. עד 15 שקל.`, scriptedModel([call, budget, optimize, textTurn('עדכנתי את הרשימה.')]));
  assert.equal(offered.cart.budget?.amountIls, 15);
  const attempted = await fixture.send('כן');
  assert.equal(attempted.cart.revision, offered.cart.revision);
  assert.match(attempted.message.content, /תקציב/u);
  assert.equal(attempted.cart.items[0]?.quantity.amount, 1);
});

test('a deal that fits the current pack count is already in the total, so nothing is offered', async () => {
  const fixture = await shoppingFixture();
  const exact = await fixture.add([0], 2);
  assert.equal(exact.status, 'completed');
  assert.equal(exact.message.options, undefined);
  assert.doesNotMatch(exact.message.content, /בכמות שביקשת/u);
});

test('only scoped choices resolve a promotion question', () => {
  assert.deepEqual(readPromotionAnswer('לאשר 1 ו־3', 3, false), [0, 2]);
  assert.deepEqual(readPromotionAnswer('תאשר את מבצע 2', 3, false), [1]);
  assert.equal(readPromotionAnswer('לאשר 4', 3, false), 'choose');
  assert.equal(readPromotionAnswer('תוסיף 2 חבילות', 3, false), null);
  assert.equal(readPromotionAnswer('אפשר לבדוק מבצעים אחרים?', 3, false), null);
});
