import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, type CartView, type UiCartOperation } from '@/lib/client/api';
import { CartEdits, type CartProblem } from '@/lib/client/cart-edits';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { applyUiCartEdit } from '@/lib/shopping/cart-service';
import { toCartView } from '@/lib/shopping/cart-view';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, MATCHING_CODES } from '../helpers/fake-models';
import { cartItem, catalogFixture, referenceItems, STORES } from '../helpers/fixtures';

const offers = catalogFixture.filter(offer => Object.values(MATCHING_CODES).some(codes => codes.has(offer.productCode)));

interface Call { op: UiCartOperation['op']; revision: number; deferPrices: boolean; signal?: AbortSignal }

/**
 * The real cart service on a test database behind the browser's queue. Answers wait for release(),
 * so a test decides what arrives first; `now` lets them through at once.
 */
async function browser(items = [
  ...referenceItems(),
  cartItem({ id: 'itm_butter', product: 'milk', searchTerms: ['חלב'], quantity: { amount: 1, unit: 'l' }, choiceGroup: 'grp_1' }),
  cartItem({ id: 'itm_margarine', product: 'eggs', searchTerms: ['ביצים'], quantity: { amount: 12, unit: 'units' }, choiceGroup: 'grp_1' })
]) {
  const { db } = fixtureDb(offers);
  const matcher = createFakeMatcher();
  const sessionId = 'session_browser';
  const service = (expectedRevision: number, operation: UiCartOperation, deferPrices?: true) =>
    applyUiCartEdit(db, sessionId, { expectedRevision, operation, deferPrices }, { matcher: { callModel: matcher.callModel, model: 'fake' } });
  const empty = await getOrCreateCart(db, sessionId);
  await saveCart(db, sessionId, empty.revision, { ...mutableFields(empty), items, itemsVersion: 1 });
  const start = toCartView((await service(1, { op: 'recalculate' })).cart);
  assert.equal(start.status, 'COMPLETE');

  const calls: Call[] = [];
  const waiting: Array<{ call: Call; go: () => void }> = [];
  const problems: CartProblem[] = [];
  let now = false;
  let fail: ((call: Call) => unknown) | null = null;
  const edits = new CartEdits({
    async editCart(revision, operation, options = {}) {
      const call: Call = { op: operation.op, revision, deferPrices: Boolean(options.deferPrices), signal: options.signal };
      calls.push(call);
      // The server answers from the cart as it is when the answer is released.
      if (!now) await new Promise<void>((go, stop) => {
        waiting.push({ call, go });
        options.signal?.addEventListener('abort', () => stop(new DOMException('Aborted', 'AbortError')));
      });
      const error = fail?.(call);
      if (error) throw error;
      try {
        const { cart, recalculationError } = await service(revision, operation, options.deferPrices);
        return { cart: JSON.parse(JSON.stringify(toCartView(cart))) as CartView, recalculationError };
      } catch (cause) {
        const { status = 500, code = 'ERROR', message } = cause as { status?: number; code?: string; message: string };
        throw new ApiError(status, code, message);
      }
    },
    async getCart() {
      if (fail?.({ op: 'recalculate', revision: -1, deferPrices: false })) throw new TypeError('Failed to fetch');
      return { cart: toCartView(await getOrCreateCart(db, sessionId)) };
    }
  });
  edits.adopt(start);
  edits.onProblem = problem => problems.push(problem);
  const settle = async (done: () => boolean) => {
    for (let turn = 0; turn < 400 && !done(); turn++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(done(), 'the expected state was never reached');
  };
  return {
    db, sessionId, edits, calls, problems, start, service,
    get cart() { return edits.getState().cart!; },
    ops: () => calls.map(call => call.op),
    answersAtOnce() { now = true; for (const { go } of waiting.splice(0)) go(); },
    failWith(next: typeof fail) { fail = next; },
    /** Let the oldest unanswered request with this operation through. */
    async release(op: UiCartOperation['op']) {
      await settle(() => waiting.some(({ call }) => call.op === op && !call.signal?.aborted));
      waiting.splice(waiting.findIndex(({ call }) => call.op === op && !call.signal?.aborted), 1)[0]!.go();
    },
    settled: () => settle(() => !edits.getState().updating),
    settle
  };
}

const list = (cart: CartView) => cart.items.map(item => `${item.product} · ${item.quantityLabel}`);

/** Everything about the list itself; removal times differ by a moment. */
const content = ({ items, removedItems, mode, budget, selectedStoreKey, canUndo }: CartView) => JSON.parse(JSON.stringify({
  // The units offered for editing also depend on the matched products.
  items: items.map(({ quantityUnits: _units, ...item }) => item),
  removedItems: removedItems.map(({ item: { quantityUnits: _units, ...item }, removedAt: _at, ...entry }) => ({ ...entry, item })),
  mode, budget, selectedStoreKey, canUndo
})) as object;

test('what an edit shows at once is what the server then answers', async () => {
  const edits: UiCartOperation[] = [
    { op: 'remove_item', itemId: 'itm_eggs' },
    // One of two alternatives: the other one is then simply on the list.
    { op: 'remove_item', itemId: 'itm_butter' },
    { op: 'restore_item', itemId: 'itm_eggs' },
    { op: 'set_quantity', itemId: 'itm_bread', quantity: { amount: 1, unit: 'kg' } },
    { op: 'set_quantity', itemId: 'itm_eggs', quantity: { amount: 1, maxAmount: 2, unit: 'pack' } },
    { op: 'toggle_constraint', itemId: 'itm_milk', value: '3%' },
    { op: 'toggle_constraint', itemId: 'itm_milk', value: 'Tnuva' },
    { op: 'remove_constraint', itemId: 'itm_mozzarella', value: 'shredded' },
    { op: 'undo' },
    { op: 'undo' },
    { op: 'set_mode', mode: 'preferences-first' },
    { op: 'select_store', storeKey: STORES.ramiLevy },
    { op: 'select_store', storeKey: null },
    { op: 'clear' },
    { op: 'undo' },
    { op: 'restore_item', itemId: 'itm_butter' }
  ];
  const shop = await browser();
  shop.answersAtOnce();
  for (const operation of edits) {
    const saved = shop.edits.edit(operation);
    const { cart, updating, waiting } = shop.edits.getState();
    assert.equal(updating, true, JSON.stringify(operation));
    assert.equal(waiting, false, JSON.stringify(operation));
    const shown = content(cart!);
    assert.equal(await saved, true, JSON.stringify(operation));
    await shop.settled();
    assert.deepEqual(shown, content(shop.cart), JSON.stringify(operation));
    // Once everything arrived, the cart is exactly the server's.
    assert.deepEqual(JSON.parse(JSON.stringify(shop.cart)), JSON.parse(JSON.stringify(toCartView(await getOrCreateCart(shop.db, shop.sessionId)))));
    assert.equal(shop.edits.getState().settled, shop.cart);
  }
  assert.deepEqual(shop.problems, []);
});

test('several edits show at once, are saved in order, and are priced together once', async () => {
  const shop = await browser(referenceItems());
  const saved = Promise.all([
    shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' }),
    shop.edits.edit({ op: 'set_quantity', itemId: 'itm_milk', quantity: { amount: 3, unit: 'l' } }),
    shop.edits.edit({ op: 'remove_item', itemId: 'itm_bread' })
  ]);
  assert.deepEqual(list(shop.cart), ['milk · 3 l', 'mozzarella · 500 g']);
  assert.deepEqual(shop.ops(), ['remove_item'], 'one at a time');
  shop.answersAtOnce();
  assert.deepEqual(await saved, [true, true, true]);
  await shop.settled();
  assert.deepEqual(shop.ops(), ['remove_item', 'set_quantity', 'remove_item', 'recalculate']);
  assert.ok(shop.calls.slice(0, 3).every(call => call.deferPrices) && !shop.calls[3]!.deferPrices);
  assert.deepEqual(shop.calls.map(call => call.revision), [2, 3, 4, 5]);
  assert.equal(shop.cart.status, 'COMPLETE');
  assert.equal(shop.cart.basket!.lines.length, 2);
});

test('the last prices stay visible, marked as updating, and no price is made up', async () => {
  const shop = await browser(referenceItems());
  const { start } = shop;
  void shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  await shop.release('remove_item');
  await shop.settle(() => shop.ops().includes('recalculate'));
  const { cart, updating, settled } = shop.edits.getState();
  assert.equal(updating, true);
  assert.equal(settled, start, 'the store checkout keeps the cart the server priced');
  assert.equal(cart!.revision, start.revision, 'nothing tied to a priced cart changes before the new prices');
  assert.equal(cart!.basket!.totalPriceIls, start.basket!.totalPriceIls);
  assert.deepEqual(cart!.basket!.lines, start.basket!.lines.filter(line => line.itemId !== 'itm_eggs'));
  await shop.release('recalculate');
  await shop.settled();
  assert.ok(shop.cart.basket!.totalPriceIls < start.basket!.totalPriceIls);

  // Totals the last comparison already gave are shown at once.
  void shop.edits.edit({ op: 'select_store', storeKey: STORES.ramiLevy });
  const store = shop.cart.stores.find(entry => entry.storeKey === STORES.ramiLevy)!;
  assert.deepEqual([shop.cart.basket!.storeName, shop.cart.basket!.totalPriceIls, store.isSelected], [store.storeName, store.cheapestTotalIls, true]);
  shop.answersAtOnce();
  await shop.settled();
  assert.equal(shop.cart.basket!.totalPriceIls, store.cheapestTotalIls);
  assert.equal(shop.ops().filter(op => op === 'recalculate').length, 1, 'choosing a store needs no new prices');

  void shop.edits.edit({ op: 'set_mode', mode: 'preferences-first' });
  assert.equal(shop.cart.basket!.totalPriceIls, shop.start.basketChoices ? shop.cart.basketChoices!['preferences-first']!.totalPriceIls : NaN);
  await shop.settled();
  assert.equal(shop.ops().filter(op => op === 'recalculate').length, 1, 'both baskets were already compared');
});

test('an edit does not wait for the prices of an earlier one, whichever is saved first', async () => {
  // The edit is saved first: the older prices are ignored.
  const first = await browser(referenceItems());
  void first.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  await first.release('remove_item');
  await first.settle(() => first.ops().includes('recalculate'));
  void first.edits.edit({ op: 'remove_item', itemId: 'itm_bread' });
  assert.deepEqual(first.ops(), ['remove_item', 'recalculate', 'remove_item'], 'sent while the prices are still being worked out');
  await first.release('remove_item');
  await first.settle(() => first.ops().length === 4);
  first.answersAtOnce();
  await first.settled();
  assert.deepEqual(first.cart.basket!.lines.map(line => line.itemId), ['itm_milk', 'itm_mozzarella']);

  // The prices are saved first, so the edit's revision is outdated: it is sent again by itself.
  const second = await browser(referenceItems());
  void second.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  await second.release('remove_item');
  await second.settle(() => second.ops().includes('recalculate'));
  const saved = second.edits.edit({ op: 'remove_item', itemId: 'itm_bread' });
  await second.service(second.calls.at(-1)!.revision, { op: 'recalculate' });
  await second.release('remove_item');
  await second.settle(() => second.ops().filter(op => op === 'remove_item').length === 3);
  assert.deepEqual(list(second.cart), ['milk · 2 l', 'mozzarella · 500 g'], 'the edit stays visible while it is sent again');
  second.answersAtOnce();
  assert.equal(await saved, true);
  await second.settled();
  assert.equal(second.cart.items.length, 2);
  assert.deepEqual([...first.problems, ...second.problems], []);
});

test('at most two price updates run at once', async () => {
  const shop = await browser();
  for (const itemId of ['itm_eggs', 'itm_bread', 'itm_mozzarella']) {
    void shop.edits.edit({ op: 'remove_item', itemId });
    const priced = shop.ops().filter(op => op === 'recalculate').length;
    await shop.release('remove_item');
    await shop.settle(() => shop.ops().filter(op => op === 'recalculate').length === priced + 1);
  }
  const prices = shop.calls.filter(call => call.op === 'recalculate');
  assert.deepEqual(prices.map(call => call.signal!.aborted), [true, false, false]);
  shop.answersAtOnce();
  await shop.settled();
  assert.deepEqual(shop.problems, []);
  assert.equal(shop.cart.status, 'COMPLETE');
});

test('an edit that cannot be saved is taken back with the edits after it', async () => {
  const shop = await browser(referenceItems());
  const offline = new TypeError('Failed to fetch');
  shop.failWith(() => offline);
  const saved = Promise.all([
    shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' }),
    shop.edits.edit({ op: 'undo' })
  ]);
  shop.answersAtOnce();
  assert.deepEqual(await saved, [false, false]);
  await shop.settled();
  assert.deepEqual(shop.cart, shop.start);
  assert.deepEqual(shop.problems, [{ kind: 'notSaved', error: offline }], 'one message, and the undo of a change that was never saved is not sent');
  assert.deepEqual(shop.ops(), ['remove_item']);

  // The next edit works again.
  shop.failWith(null);
  assert.equal(await shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' }), true);
  await shop.settled();
  assert.equal(shop.cart.items.length, 3);
});

test('a cart changed somewhere else wins, and the customer is told', async () => {
  const shop = await browser(referenceItems());
  shop.answersAtOnce();
  await shop.service(shop.start.revision, { op: 'remove_item', itemId: 'itm_milk' });
  assert.equal(await shop.edits.edit({ op: 'set_quantity', itemId: 'itm_milk', quantity: { amount: 5, unit: 'l' } }), false);
  await shop.settled();
  assert.deepEqual(list(shop.cart), ['eggs · 12 units', 'bread · 500 g', 'mozzarella · 500 g']);
  assert.deepEqual(shop.problems, [{ kind: 'conflict' }]);
});

test('prices that cannot be updated leave the saved cart, without old prices', async () => {
  const shop = await browser(referenceItems());
  shop.answersAtOnce();
  shop.failWith(call => call.op === 'recalculate' && call.revision > 0 ? new ApiError(504, 'TIMEOUT', 'Too slow.') : null);
  assert.equal(await shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' }), true);
  await shop.settled();
  assert.deepEqual([shop.cart.status, shop.cart.basket, shop.cart.items.length], ['NEEDS_CALCULATION', null, 3]);
  assert.deepEqual(shop.problems.map(problem => problem.kind), ['noPrices']);
  assert.equal(shop.ops().filter(op => op === 'recalculate').length, 1, 'the customer decides when to try again');

  shop.failWith(null);
  await shop.edits.edit({ op: 'recalculate' });
  await shop.settled();
  assert.equal(shop.cart.status, 'COMPLETE');
});

test('a store chosen while prices are updating is saved once they arrive', async () => {
  const shop = await browser(referenceItems());
  void shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  await shop.release('remove_item');
  await shop.settle(() => shop.ops().includes('recalculate'));
  const chosen = shop.edits.edit({ op: 'select_store', storeKey: STORES.ramiLevy });
  assert.equal(shop.cart.selectedStoreKey, STORES.ramiLevy, 'shown at once');
  assert.deepEqual(shop.ops(), ['remove_item', 'recalculate']);
  shop.answersAtOnce();
  assert.equal(await chosen, true);
  await shop.settled();
  assert.deepEqual(shop.ops(), ['remove_item', 'recalculate', 'select_store']);
  assert.equal(shop.cart.basket!.storeKey, STORES.ramiLevy);
});

test('the assistant starts from the saved cart, and undo takes its whole request back at once', async () => {
  const shop = await browser(referenceItems());
  void shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  void shop.edits.edit({ op: 'remove_item', itemId: 'itm_bread' });
  let ready = false;
  const paused = shop.edits.pause().then(() => { ready = true; });
  assert.equal(await shop.edits.edit({ op: 'clear' }), false, 'nothing is accepted while the assistant has the cart');
  await shop.release('remove_item');
  assert.equal(ready, false, 'one edit is still being saved');
  await shop.release('remove_item');
  await paused;
  assert.deepEqual(shop.ops(), ['remove_item', 'remove_item'], 'prices wait for the assistant');

  // The assistant changes the cart twice for one request and leaves it priced.
  const revision = shop.calls.at(-1)!.revision + 1;
  const { cart } = await shop.service(revision, { op: 'set_quantity', itemId: 'itm_milk', quantity: { amount: 4, unit: 'l' } });
  shop.edits.adopt(toCartView(cart));
  shop.edits.adopt(shop.start);
  assert.deepEqual(list(shop.cart), ['milk · 4 l', 'mozzarella · 500 g'], 'an older cart never replaces a newer one');
  shop.edits.resume();
  assert.equal(shop.edits.getState().updating, false);
  void shop.edits.edit({ op: 'undo' });
  assert.deepEqual(list(shop.cart), ['milk · 2 l', 'mozzarella · 500 g']);
  shop.answersAtOnce();
  await shop.settled();
  assert.deepEqual(list(shop.cart), ['milk · 2 l', 'mozzarella · 500 g']);

  // The prices the assistant did not need to update are asked for afterwards.
  void shop.edits.edit({ op: 'remove_item', itemId: 'itm_mozzarella' });
  await shop.edits.pause();
  shop.edits.resume();
  await shop.settled();
  assert.equal(shop.cart.status, 'COMPLETE');
  assert.deepEqual(shop.problems, []);
});

test('a new chat starts with its own cart and forgets the old one', async () => {
  const shop = await browser(referenceItems());
  void shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  await shop.release('remove_item');
  await shop.settle(() => shop.ops().includes('recalculate'));
  await shop.edits.pause();
  assert.equal(shop.calls.at(-1)!.signal!.aborted, true);
  const fresh: CartView = { ...shop.start, revision: 0, items: [], status: 'EMPTY', basket: null, canUndo: false };
  shop.edits.restart(fresh);
  assert.deepEqual(shop.edits.getState(), { cart: fresh, settled: fresh, updating: false, waiting: false });
  shop.answersAtOnce();
  void shop.edits.edit({ op: 'undo' });
  assert.equal(shop.edits.getState().waiting, true, 'the changes of the old cart cannot be undone here');
  await shop.settled();
});

test('a result only the server knows is not guessed', async () => {
  const shop = await browser(referenceItems());
  shop.answersAtOnce();
  await shop.edits.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  await shop.settled();
  // Another tab takes out the bread: the step this page would undo is no longer the last one.
  await shop.service(shop.cart.revision, { op: 'remove_item', itemId: 'itm_bread' });
  shop.edits.adopt(toCartView(await getOrCreateCart(shop.db, shop.sessionId)));
  void shop.edits.edit({ op: 'undo' });
  assert.equal(shop.edits.getState().waiting, true);
  assert.equal(shop.cart.items.length, 2);
  await shop.settled();
  assert.equal(shop.edits.getState().waiting, false);
  assert.deepEqual(list(shop.cart), ['milk · 2 l', 'bread · 500 g', 'mozzarella · 500 g']);
});

test('prices are updated for the newest cart when it changed somewhere else', async () => {
  // Before the prices are asked for, and while they are being worked out.
  for (const meanwhile of [false, true]) {
    const shop = await browser(referenceItems());
    shop.answersAtOnce();
    const elsewhere = () => shop.service(shop.start.revision, { op: 'remove_item', itemId: 'itm_bread' }, true);
    if (!meanwhile) await elsewhere();
    void shop.edits.edit({ op: 'recalculate' });
    if (meanwhile) await elsewhere();
    await shop.settled();
    assert.deepEqual(shop.ops(), ['recalculate', 'recalculate']);
    assert.deepEqual([shop.cart.status, shop.cart.items.length], ['COMPLETE', 3]);
    assert.deepEqual(shop.problems, []);
  }
});
