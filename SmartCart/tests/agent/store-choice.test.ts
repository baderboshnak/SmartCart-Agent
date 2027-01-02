import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { runShoppingAgent } from '@/lib/agent/agent';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { createSession } from '@/lib/db/sessions.repository';
import { toCartView } from '@/lib/shopping/cart-view';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, functionCallTurn, lastToolResponses, MATCHING_CODES, scriptedModel, textTurn, type ScriptStep } from '../helpers/fake-models';
import { catalogFixture, referenceItems, STORES } from '../helpers/fixtures';

const VICTORY = 'victory:7290696200003:001:097';
const offers = catalogFixture.filter(offer => Object.values(MATCHING_CODES).some(codes => codes.has(offer.productCode)));
/** Victory sells everything but bread, in the same packages as Rami Levy and for less. */
const victory = offers.filter(offer => offer.retailer === 'rami_levy' && !MATCHING_CODES.bread!.has(offer.productCode)).map((offer): CatalogRecord => ({
  ...offer, _id: `${VICTORY}:${offer.productCode}`, retailer: 'victory', chainId: '7290696200003', subChainId: '001', storeId: '097',
  pricing: { ...offer.pricing, listedPriceIls: Math.round(offer.pricing.listedPriceIls * 90) / 100 }
}));

/** A customer with the reference list, comparing Shufersal and Rami Levy. */
async function customer() {
  const { db } = fixtureDb([...offers, ...victory]);
  const { session } = await createSession(db);
  const empty = await getOrCreateCart(db, session._id, [STORES.shufersal, STORES.ramiLevy]);
  await saveCart(db, session._id, empty.revision, { ...mutableFields(empty), items: referenceItems(), itemsVersion: 1 });
  return async (message: string, steps: ScriptStep[]) => {
    const model = scriptedModel(steps);
    const { message: reply } = await runShoppingAgent({
      db, sessionId: session._id, message, model, matcher: { callModel: createFakeMatcher().callModel, model: 'store-choice' },
      emit: () => {}, signal: new AbortController().signal
    });
    return { reply: reply.content, requests: model.requests, cart: (await getCart(db, session._id))! };
  };
}
const setStores = (storeKeys: string[], userQuote: string) => functionCallTurn([{ name: 'setComparedStores', args: { storeKeys, userQuote } }]);
const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);

test('the customer adds a store by chat and hears what it lacks and the price without that', async () => {
  const send = await customer();
  const message = 'תוסיף גם את ויקטורי להשוואה';
  const { reply, cart } = await send(message, [
    setStores([STORES.shufersal, STORES.ramiLevy, VICTORY], message), optimize,
    request => {
      const { response } = lastToolResponses(request)[0]!;
      const { stores, fairComparison } = (response as { result: { stores: Array<{ storeKey: string; sameProductsTotalIls: number }>; fairComparison: { missingInSomeStores: unknown } } }).result;
      assert.deepEqual(fairComparison.missingInSomeStores, [{ product: 'bread', missingIn: ['Victory · store 097'] }]);
      const price = (storeKey: string) => stores.find(store => store.storeKey === storeKey)!.sameProductsTotalIls;
      return textTurn(`בוויקטורי חסר לחם. בלי הלחם: רמי לוי ₪${price(STORES.ramiLevy)}, ויקטורי ₪${price(VICTORY)}.`);
    }
  ]);
  assert.deepEqual(cart.storeKeys, [STORES.shufersal, STORES.ramiLevy, VICTORY]);
  const view = toCartView(cart);
  const shared = (storeKey: string) => view.stores.find(store => store.storeKey === storeKey)!.sharedTotalIls;
  assert.equal(reply, `בוויקטורי חסר לחם. בלי הלחם: רמי לוי ₪${shared(STORES.ramiLevy)}, ויקטורי ₪${shared(VICTORY)}.`, 'the verified answer is kept as written');
  assert.ok(shared(VICTORY)! < shared(STORES.ramiLevy)!);
});

test('new stores are priced even when the model forgets to, and need the customer’s own words', async () => {
  const send = await customer();
  const invented = await send('מה שלומך?', [setStores([VICTORY], 'תחליף לוויקטורי'), textTurn('שלום!')]);
  assert.deepEqual(invented.cart.storeKeys, [STORES.shufersal, STORES.ramiLevy], 'nobody asked for another store');

  const { cart } = await send('רק ויקטורי ושופרסל', [setStores([VICTORY, STORES.shufersal], 'רק ויקטורי ושופרסל'), textTurn('בסדר')]);
  assert.deepEqual(new Set(cart.storeKeys), new Set([VICTORY, STORES.shufersal]));
  assert.equal(toCartView(cart).status, 'COMPLETE');
});

test('buying in a store that is not compared yet first adds it to the comparison', async () => {
  const send = await customer();
  const message = 'אני רוצה לקנות בוויקטורי';
  const select = functionCallTurn([{ name: 'selectStore', args: { storeKey: VICTORY, userQuote: message } }]);
  const { cart } = await send(message, [
    optimize, select,
    request => {
      assert.match(JSON.stringify(lastToolResponses(request)[0]!.response), /setComparedStores/u);
      return setStores([STORES.shufersal, VICTORY], message);
    },
    optimize, select, textTurn('בוויקטורי חסר לחם.')
  ]);
  assert.equal(cart.selectedStoreKey, VICTORY);
  assert.equal(toCartView(cart).partialBasket?.storeKey, VICTORY);
});

test('a catalog search looks in the compared stores unless another store is named', async () => {
  const send = await customer();
  const names = (response: Record<string, unknown>) =>
    new Set((response as { result: { query: { results: Array<{ store: string }> } } }).result.query.results.map(result => result.store));
  await send('יש חלב?', [
    functionCallTurn([{ name: 'searchProducts', args: { query: ['חלב'] } }, { name: 'searchProducts', args: { query: ['חלב'], storeKeys: [VICTORY] } }]),
    request => {
      const [compared, victoryOnly] = lastToolResponses(request).map(({ response }) => names(response));
      assert.ok(compared!.size > 0 && ![...compared!].some(store => store.includes('Victory')), [...compared!].join());
      assert.deepEqual([...victoryOnly!], ['Victory · store 097']);
      return textTurn('כן.');
    }
  ]);
});
