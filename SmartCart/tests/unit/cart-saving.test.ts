import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from 'mongodb';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import type { Cart } from '@/lib/shared/types';
import { applyUiCartEdit, type UiCartOperation } from '@/lib/shopping/cart-service';
import { toCartView } from '@/lib/shopping/cart-view';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, MATCHING_CODES } from '../helpers/fake-models';
import { catalogFixture, referenceItems, STORES } from '../helpers/fixtures';

// Only the offers the controlled matcher accepts: the rest would be rejected and only take time.
const offers = catalogFixture.filter(offer => Object.values(MATCHING_CODES).some(codes => codes.has(offer.productCode)));

type Write = Record<'$set' | '$push' | '$pop' | '$inc', Record<string, unknown> | undefined>;

/** A priced cart in the test database, and what each later edit reads and writes. */
async function pricedCart() {
  const { db: fixture } = fixtureDb(offers);
  const writes: Write[] = [];
  let cartReads = 0;
  const db = {
    collection(name: string) {
      const real = fixture.collection(name);
      if (name !== 'carts') return real;
      return {
        ...real,
        findOne: (...args: Parameters<typeof real.findOne>) => { cartReads++; return real.findOne(...args); },
        findOneAndUpdate: (filter: object, update: Write, options: object) => {
          if (update.$set) writes.push(update);
          return real.findOneAndUpdate(filter, update as never, options as never);
        }
      };
    }
  } as unknown as Db;
  const matcher = createFakeMatcher();
  const deps = { matcher: { callModel: matcher.callModel, model: 'fake' } };
  const sessionId = 'session_saving';
  const empty = await getOrCreateCart(db, sessionId);
  await saveCart(db, sessionId, empty.revision, { ...mutableFields(empty), items: referenceItems(), itemsVersion: 1 });
  let { cart } = await applyUiCartEdit(db, sessionId, { expectedRevision: 1, operation: { op: 'recalculate' } }, deps);
  assert.equal(toCartView(cart).status, 'COMPLETE');
  return {
    db, sessionId,
    current: () => cart,
    async edit(operation: UiCartOperation, options: { deferPrices?: true } = {}) {
      writes.length = 0;
      cartReads = 0;
      ({ cart } = await applyUiCartEdit(db, sessionId, { expectedRevision: cart.revision, operation, ...options }, deps));
      return { cart, writes: writes.map(write => ({ fields: Object.keys(write.$set!), undoStep: Boolean(write.$push) })), cartReads };
    }
  };
}

const withoutHistory = ({ history: _history, ...cart }: Cart) => JSON.parse(JSON.stringify(cart)) as object;
const small = ['itemsVersion', 'mode', 'budget', 'selectedStoreKey', 'storeKeys', 'updatedAt', 'expiresAt'];

test('an edit sends only what changed, and never reads the cart twice', async () => {
  const shopping = await pricedCart();
  const store = await shopping.edit({ op: 'select_store', storeKey: STORES.ramiLevy });
  assert.deepEqual(store, { cart: store.cart, cartReads: 0, writes: [{ fields: small, undoStep: true }] });

  const quantity = await shopping.edit({ op: 'set_quantity', itemId: 'itm_milk', quantity: { amount: 4, unit: 'l' } });
  assert.equal(quantity.cartReads, 0);
  assert.deepEqual(quantity.writes.map(write => write.undoStep), [true, false], 'new prices are not an undo step');
  assert.deepEqual(new Set(quantity.writes[0]!.fields), new Set([...small, 'items', 'removedItems']), 'the outdated prices are not sent again');
  assert.deepEqual(new Set(quantity.writes[1]!.fields), new Set([...small, 'calculation']), 'the prices are sent without the list');

  // What an edit returns is what the next request reads.
  assert.deepEqual(withoutHistory(quantity.cart), withoutHistory((await getCart(shopping.db, shopping.sessionId))!));
  assert.equal(toCartView(quantity.cart).status, 'COMPLETE');
});

test('an edit with deferred prices is saved without calculating; the prices then match a normal edit', async () => {
  const quick = await pricedCart();
  const saved = await quick.edit({ op: 'remove_item', itemId: 'itm_eggs' }, { deferPrices: true });
  assert.equal(saved.writes.length, 1, 'one save');
  const waiting = toCartView(saved.cart);
  assert.equal(waiting.status, 'NEEDS_CALCULATION');
  assert.equal(waiting.basket, null, 'outdated prices are never shown as current');
  assert.deepEqual(waiting.removedItems.map(item => item.itemId), ['itm_eggs']);
  const priced = await quick.edit({ op: 'recalculate' });

  const normal = await pricedCart();
  const together = await normal.edit({ op: 'remove_item', itemId: 'itm_eggs' });
  assert.deepEqual(toCartView(priced.cart).basket, toCartView(together.cart).basket);

  // Choosing a store and emptying the cart need no new prices.
  assert.equal(toCartView((await quick.edit({ op: 'select_store', storeKey: STORES.shufersal }, { deferPrices: true })).cart).status, 'COMPLETE');
  const cleared = await quick.edit({ op: 'clear' }, { deferPrices: true });
  assert.equal(toCartView(cleared.cart).status, 'EMPTY');
  assert.ok(cleared.writes[0]!.fields.includes('calculation'), 'an empty cart keeps no prices');
});

test('undo and putting a product back work on the cart that was just loaded', async () => {
  const shopping = await pricedCart();
  await shopping.edit({ op: 'remove_item', itemId: 'itm_eggs' }, { deferPrices: true });
  const undone = await shopping.edit({ op: 'undo' }, { deferPrices: true });
  assert.equal(undone.cartReads, 0);
  assert.deepEqual(undone.cart.items.map(item => item.id), ['itm_milk', 'itm_eggs', 'itm_bread', 'itm_mozzarella']);
  assert.deepEqual(undone.cart.removedItems, []);
  assert.equal(undone.cart.calculation, null);

  await shopping.edit({ op: 'remove_item', itemId: 'itm_bread' }, { deferPrices: true });
  const restored = await shopping.edit({ op: 'restore_item', itemId: 'itm_bread' }, { deferPrices: true });
  assert.equal(restored.cartReads, 0);
  assert.deepEqual(restored.cart.items.map(item => item.id), ['itm_milk', 'itm_eggs', 'itm_bread', 'itm_mozzarella']);
});
