import assert from 'node:assert/strict';
import { test } from 'node:test';
import { READING_DECLARATION, type CallModel } from '@engine/smartcart-matcher.mjs';
import { runShoppingAgent } from '@/lib/agent/agent';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { COLLECTIONS } from '@/lib/db/mongodb';
import { createSession } from '@/lib/db/sessions.repository';
import { CartPipeline } from '@/lib/shopping/pipeline';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, functionCallTurn, parseMatcherPrompt, scriptedModel, textTurn, type ScriptStep } from '../helpers/fake-models';
import { catalogFixture, referenceItems } from '../helpers/fixtures';

const milk = { sourceText: '2 liters of 3% milk', product: 'milk', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'l' },
  constraintEvidence: [{ type: 'REQUIREMENT', kind: 'OTHER', sourceText: '3%' }] };
const addMilk = functionCallTurn([{ name: 'addItems', args: { requestText: milk.sourceText, items: [milk] } }]);
const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);

/** One customer with the sample catalog, and a matcher that holds its answers until answer() is called. */
async function customer(model: string) {
  const { db, tables } = fixtureDb(catalogFixture);
  const { session } = await createSession(db);
  const fake = createFakeMatcher();
  const checked: string[] = [];
  const unfinished: Promise<unknown>[] = [];
  let answer!: () => void;
  let started!: () => void;
  const answers = new Promise<void>(resolve => { answer = resolve; });
  const checksStarted = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  const callModel: CallModel = async args => {
    calls++;
    if (args.declaration.name !== READING_DECLARATION.name) {
      checked.push(...parseMatcherPrompt(args.prompt).candidates.map(candidate => candidate.id));
      started();
      await answers;
    }
    return fake.callModel(args);
  };
  return {
    db, sessionId: session._id, matcher: { callModel, model }, checked, unfinished, answer, checksStarted,
    calls: () => calls,
    runs: () => tables.get(COLLECTIONS.agentRuns) as Array<{ matcherModelCalls: number }>,
    async send(message: string, steps: ScriptStep[]) {
      const { message: reply } = await runShoppingAgent({
        db, sessionId: session._id, message, model: scriptedModel(steps), matcher: { callModel, model },
        emit: () => {}, signal: new AbortController().signal, defer: work => { unfinished.push(work); }
      });
      return { reply, cart: (await getCart(db, session._id))! };
    }
  };
}

test('products are checked while Gemini plans its next step, and pricing joins those checks', { timeout: 20_000 }, async () => {
  const shopper = await customer('early-join');
  const { cart } = await shopper.send(milk.sourceText, [addMilk, async () => {
    // Nobody has asked for prices yet. Without the early start this would wait forever.
    await shopper.checksStarted;
    shopper.answer();
    return optimize;
  }, textTurn('Your basket is ready.')]);
  assert.equal(cart.calculation?.status, 'COMPLETE');
  assert.ok(shopper.checked.length > 12, 'several calls of products were checked');
  assert.equal(new Set(shopper.checked).size, shopper.checked.length, 'no product was checked twice');
  assert.equal(shopper.runs()[0]!.matcherModelCalls, shopper.calls());
});

test('a question reaches the customer at once; the checks finish behind it and are saved for the next message', { timeout: 20_000 }, async () => {
  const shopper = await customer('early-question');
  const question = 'What kind of chocolate treat would you like?';
  const { reply, cart } = await shopper.send('I want 2 liters of 3% milk and something tasty with chocolate', [addMilk, async () => {
    await shopper.checksStarted;
    return functionCallTurn([{ name: 'requestClarification', args: { question, options: ['Chocolate bar', 'Chocolate spread'] } }]);
  }]);
  assert.equal(reply.content, question, 'the question did not wait for the checks');
  assert.equal(cart.calculation, null);
  assert.equal(shopper.unfinished.length, 1, 'the host is told about the checks still running');

  shopper.answer();
  await Promise.all(shopper.unfinished);
  const checkedBefore = shopper.checked.length;
  const next = await shopper.send('Only the milk, show me prices', [optimize, textTurn('Your basket is ready.')]);
  assert.equal(next.cart.calculation?.status, 'COMPLETE');
  assert.equal(shopper.checked.length, checkedBefore, 'pricing used the saved checks');
});

test('a message that does not change the cart starts no checks', async () => {
  const shopper = await customer('early-read-only');
  const cart = await getOrCreateCart(shopper.db, shopper.sessionId);
  await saveCart(shopper.db, shopper.sessionId, cart.revision, mutableFields({ ...cart, items: referenceItems() }));
  await shopper.send('Hello', [functionCallTurn([{ name: 'getCurrentCart', args: {} }]), textTurn('Hello! Your list has four products.')]);
  assert.equal(shopper.calls(), 0);
  assert.deepEqual(shopper.unfinished, []);
});

test('a failed early check stops nothing, and pricing tries it again', async () => {
  const shopper = await customer('early-failure');
  shopper.answer();
  let failures = 0;
  const pipeline = new CartPipeline({ db: shopper.db, matcher: { ...shopper.matcher, callModel: async args => {
    if (args.declaration.name !== READING_DECLARATION.name && !failures++) throw Object.assign(new Error('bad request'), { status: 400 });
    return shopper.matcher.callModel(args);
  } } });
  const cart = { ...await getOrCreateCart(shopper.db, shopper.sessionId), items: referenceItems() };
  await pipeline.prepare(cart);
  assert.ok(failures > 0, 'one check failed');
  const calculation = await pipeline.calculate(cart);
  assert.equal(calculation.status, 'COMPLETE');
  assert.equal(calculation.itemDiagnostics.length, 4);
});
