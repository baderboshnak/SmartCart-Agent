import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { answerProblems } from '@/lib/agent/answer-check';
import { fallbackSummary } from '@/lib/agent/agent';
import { buildSystemInstruction } from '@/lib/agent/prompts';
import { previewEdits } from '@/lib/client/cart-preview';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { findStores } from '@/lib/db/stores.repository';
import type { Cart, ShoppingMode } from '@/lib/shared/types';
import { applyCartOperations } from '@/lib/shopping/cart-ops';
import { applyUiCartEdit, type UiCartOperation } from '@/lib/shopping/cart-service';
import { summarizeCalculationForAgent, toCartView, type CartView } from '@/lib/shopping/cart-view';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, MATCHING_CODES } from '../helpers/fake-models';
import { cartItem, catalogFixture, referenceItems, STORES } from '../helpers/fixtures';

const { shufersal: SHUFERSAL, ramiLevy: RAMI_LEVY } = STORES;
const VICTORY = 'victory:7290696200003:001:097';
const QUIK = 'quik:7290055700007:001:520';

const sells = (...products: string[]) => (offer: CatalogRecord) => products.some(product => MATCHING_CODES[product]!.has(offer.productCode));
const both = catalogFixture.filter(sells('milk', 'eggs', 'bread', 'mozzarella'));
/** The same products in another store, for a fifth less. */
const soldAt = (storeKey: string, offers: CatalogRecord[]) => offers.filter(offer => offer.retailer === 'rami_levy').map(offer => {
  const [retailer, chainId, subChainId, storeId] = storeKey.split(':') as [string, string, string, string];
  return { ...offer, _id: `${storeKey}:${offer.productCode}`, retailer, chainId, subChainId, storeId,
    pricing: { ...offer.pricing, listedPriceIls: Math.round(offer.pricing.listedPriceIls * 80) / 100 } };
});
/** Victory has milk and eggs, but no bread or mozzarella. */
const withVictory = [...both, ...soldAt(VICTORY, both.filter(sells('milk', 'eggs')))];

/** A priced cart, compared in these stores, and what the customer sees after each edit. */
async function shopper(offers: CatalogRecord[], storeKeys: string[] | null, options: { items?: Cart['items']; mode?: ShoppingMode } = {}) {
  const { db } = fixtureDb(offers);
  const matcher = createFakeMatcher();
  const sessionId = 'session_stores';
  const empty = await getOrCreateCart(db, sessionId, storeKeys);
  await saveCart(db, sessionId, empty.revision, {
    ...mutableFields(empty), items: options.items ?? referenceItems(), mode: options.mode ?? 'cheapest', itemsVersion: 1
  });
  const edit = async (operation: UiCartOperation, deferPrices?: true): Promise<CartView> => {
    const { revision } = (await getCart(db, sessionId))!;
    const result = await applyUiCartEdit(db, sessionId, { expectedRevision: revision, operation, deferPrices },
      { matcher: { callModel: matcher.callModel, model: 'fake' } });
    assert.equal(result.recalculationError, null);
    return toCartView(result.cart);
  };
  const view = await edit({ op: 'recalculate' });
  return { db, edit, view, cart: async () => (await getCart(db, sessionId))! };
}
const storeIn = (view: CartView, storeKey: string) => view.stores.find(store => store.storeKey === storeKey)!;

test('a store that lacks products shows them, and every store gets a price for only what all of them have', async () => {
  const compared = [SHUFERSAL, RAMI_LEVY, VICTORY];
  const [milk, eggs] = referenceItems();
  for (const mode of ['cheapest', 'preferences-first'] as const) {
    const { view } = await shopper(withVictory, compared, { mode });
    // What the same stores charge for a list that only has the products all of them sell.
    const { view: shared } = await shopper(withVictory, compared, { mode, items: [milk!, eggs!] });
    assert.equal(view.status, 'COMPLETE');
    assert.deepEqual(new Set(view.stores.map(store => store.storeKey)), new Set(compared));
    const victory = storeIn(view, VICTORY);
    assert.equal(victory.complete, false);
    assert.deepEqual(victory.missingItems.map(item => item.itemId), ['itm_bread', 'itm_mozzarella']);
    assert.deepEqual(view.coverage, {
      listCount: 4, sharedCount: 2, partlyMissing: ['bread', 'mozzarella'].map(product => ({
        itemId: `itm_${product}`, product, missingIn: [{ storeKey: VICTORY, storeName: 'Victory · store 097' }]
      }))
    });
    const total = mode === 'cheapest' ? 'cheapestTotalIls' : 'preferencesFirstTotalIls';
    for (const storeKey of compared) assert.equal(storeIn(view, storeKey).sharedTotalIls, storeIn(shared, storeKey)[total], `${mode} at ${storeKey}`);
    assert.deepEqual(victory.available, { lineCount: 2, totalIls: storeIn(shared, VICTORY)[total] });
    assert.equal(shared.coverage, null, 'stores with the same products need no second price');
    assert.ok(shared.stores.every(store => store.sharedTotalIls === null));
  }
});

test('a store with nothing from the list is shown, and does not empty the fair comparison', async () => {
  const { view } = await shopper(withVictory, [SHUFERSAL, RAMI_LEVY, VICTORY, QUIK]);
  const quik = storeIn(view, QUIK);
  assert.equal(quik.complete, false);
  assert.equal(quik.missingItems.length, 4);
  assert.equal(quik.available, null);
  assert.equal(quik.sharedTotalIls, null);
  assert.equal(view.coverage?.sharedCount, 2);
  assert.ok([SHUFERSAL, RAMI_LEVY, VICTORY].every(storeKey => storeIn(view, storeKey).sharedTotalIls! > 0));
});

test('without a full basket anywhere, the store with the most products is shown with its own prices', async () => {
  const offers = [...soldAt(VICTORY, both.filter(sells('milk', 'eggs', 'bread'))), ...soldAt(QUIK, both.filter(sells('milk', 'mozzarella')))];
  const { view, edit } = await shopper(offers, [VICTORY, QUIK]);
  assert.equal(view.status, 'NO_COMPLETE_BASKET');
  assert.equal(view.basket, null, 'a partial basket is never the basket to order');
  assert.equal(view.partialBasket?.storeKey, VICTORY);
  assert.deepEqual([view.partialBasket?.lineCount, view.partialBasket?.listCount], [3, 4]);
  assert.deepEqual(view.partialBasket?.lines.map(line => line.itemId), ['itm_milk', 'itm_eggs', 'itm_bread']);
  assert.equal(view.partialBasket?.totalPriceIls, storeIn(view, VICTORY).available?.totalIls);

  const quik = await edit({ op: 'select_store', storeKey: QUIK });
  assert.equal(quik.partialBasket?.storeKey, QUIK);
  assert.deepEqual(quik.partialBasket?.lines.map(line => line.itemId), ['itm_milk', 'itm_mozzarella']);
});

test('two alternatives count as one product: a store needs only one of them', async () => {
  const [milk, , bread] = referenceItems();
  const choice = [{ ...milk!, choiceGroup: 'grp_1' }, cartItem({ id: 'itm_eggs', product: 'eggs', searchTerms: ['ביצים'], quantity: { amount: 12, unit: 'units' }, choiceGroup: 'grp_1' }), bread!];
  const offers = [...soldAt(VICTORY, both.filter(sells('milk', 'bread'))), ...soldAt(QUIK, both.filter(sells('eggs')))];
  const { view } = await shopper(offers, [VICTORY, QUIK], { items: choice });
  assert.equal(storeIn(view, VICTORY).complete, true);
  assert.deepEqual(view.coverage?.partlyMissing.map(line => line.itemId), ['itm_bread']);
  assert.deepEqual([view.coverage?.sharedCount, view.coverage?.listCount], [1, 2]);
  assert.ok(storeIn(view, QUIK).sharedTotalIls! > 0);
});

test('the customer chooses one to four offered stores; the prices, the chosen store and undo follow', async t => {
  const { edit, view } = await shopper(withVictory, [SHUFERSAL, RAMI_LEVY]);
  assert.deepEqual(view.storeKeys, [SHUFERSAL, RAMI_LEVY]);
  assert.equal(storeIn(await edit({ op: 'select_store', storeKey: RAMI_LEVY }), RAMI_LEVY).isSelected, true);

  const waiting = await edit({ op: 'set_stores', storeKeys: [SHUFERSAL, VICTORY] }, true);
  assert.equal(waiting.status, 'NEEDS_CALCULATION', 'old prices are not shown as current');
  const changed = await edit({ op: 'recalculate' });
  assert.deepEqual(changed.storeKeys, [SHUFERSAL, VICTORY]);
  assert.deepEqual(new Set(changed.stores.map(store => store.storeKey)), new Set([SHUFERSAL, VICTORY]));
  assert.equal(changed.selectedStoreKey, null, 'a store that is no longer compared cannot stay chosen');
  assert.equal(changed.basket?.storeKey, SHUFERSAL);

  const undone = await edit({ op: 'undo' });
  assert.deepEqual(undone.storeKeys, [SHUFERSAL, RAMI_LEVY]);
  assert.equal(undone.selectedStoreKey, RAMI_LEVY);
  await edit({ op: 'set_stores', storeKeys: [VICTORY] });
  assert.deepEqual((await edit({ op: 'clear' })).storeKeys, [VICTORY], 'an emptied cart keeps the store choice');

  const previous = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = previous; });
  const cart = { items: [], recipePlans: [], itemsVersion: 1, selectedStoreKey: null } as unknown as Cart;
  const choose = (...storeKeys: string[]) => applyCartOperations(cart, [{ op: 'set_stores', storeKeys }]).cart.storeKeys;
  assert.deepEqual(choose(QUIK, SHUFERSAL, QUIK), [SHUFERSAL, QUIK], 'each store once, in the order they are offered');
  assert.throws(() => choose(), /between 1 and 4/u);
  assert.throws(() => choose(SHUFERSAL, RAMI_LEVY, VICTORY, QUIK, 'carrefour:7290055700007:001:530'), /between 1 and 4/u);
  assert.throws(() => choose('super_sapir:7290058156016:002:034'), /does not offer/u);
});

test('the browser shows a new store choice at once, as the server saves it', async () => {
  const { edit, view } = await shopper(withVictory, [SHUFERSAL, RAMI_LEVY, VICTORY]);
  const chosen = await edit({ op: 'select_store', storeKey: RAMI_LEVY });
  const { cart: preview, complete } = previewEdits(chosen, [view], [{ op: 'set_stores', storeKeys: [SHUFERSAL, VICTORY] }]);
  const saved = await edit({ op: 'set_stores', storeKeys: [SHUFERSAL, VICTORY] });
  assert.equal(complete, true);
  assert.deepEqual(preview.storeKeys, saved.storeKeys);
  assert.equal(preview.selectedStoreKey, saved.selectedStoreKey);
  assert.deepEqual(new Set(preview.stores.map(store => store.storeKey)), new Set(saved.stores.map(store => store.storeKey)));
  assert.equal(preview.coverage, null, 'the old fair comparison included another store');
});

test('the assistant knows which stores are compared, which others it can offer, and what each one lacks', async () => {
  const { db, cart: saved } = await shopper(withVictory, [SHUFERSAL, RAMI_LEVY]);
  const instruction = buildSystemInstruction({ cart: await saved(), stores: await findStores(db), today: '2027-01-01', pendingClarification: null, language: 'he' });
  const [, comparedNow, others] = /# Stores compared in this cart\n([\s\S]*?)\n\n# Other stores the customer can compare\n([\s\S]*?)\n\n/u.exec(instruction)!;
  assert.ok(comparedNow!.includes(SHUFERSAL) && comparedNow!.includes(RAMI_LEVY) && !comparedNow!.includes(VICTORY));
  assert.ok(others!.includes(VICTORY) && !others!.includes(SHUFERSAL));

  const three = await (await shopper(withVictory, [SHUFERSAL, RAMI_LEVY, VICTORY])).cart();
  const summary = summarizeCalculationForAgent(three);
  assert.ok('fairComparison' in summary && summary.fairComparison);
  assert.deepEqual(summary.fairComparison.missingInSomeStores, [
    { product: 'bread', missingIn: ['Victory · store 097'] }, { product: 'mozzarella', missingIn: ['Victory · store 097'] }
  ]);
  const view = toCartView(three);
  for (const store of summary.stores) {
    const shown = storeIn(view, store.storeKey);
    assert.equal(store.sameProductsTotalIls, shown.sharedTotalIls);
    if (!store.complete) assert.deepEqual(store, { ...store, productsAvailable: '2 of 4', availableTotalIls: shown.available!.totalIls });
  }
});

test('an answer may quote a store without the whole list only when it says something is missing', async () => {
  const { db, cart: saved, view } = await shopper(withVictory, [SHUFERSAL, RAMI_LEVY, VICTORY]);
  const cart = await saved();
  const stores = await findStores(db);
  const problems = (text: string, language: 'he' | 'en' = 'he') => answerProblems(text, { cart, language, message: 'השוואת מחירים', cartChanged: false, stores });
  const victory = storeIn(view, VICTORY).available!.totalIls;
  const fair = storeIn(view, SHUFERSAL).sharedTotalIls!;
  assert.notEqual(storeIn(view, SHUFERSAL).cheapestTotalIls, fair);
  assert.deepEqual(problems(`בוויקטורי חסרים לחם ומוצרלה. בלי המוצרים האלה: שופרסל ₪${fair}, ויקטורי ₪${victory}.`), []);
  assert.deepEqual(problems(`Victory has 2 of 4 products for ₪${victory}. Without the missing ones, Shufersal is ₪${fair}.`, 'en'), []);
  assert.deepEqual(problems(`הכי זול בוויקטורי: ₪${victory}.`), ['price'], 'a cheap incomplete basket is not the cheapest');
  assert.deepEqual(problems(`אפשר גם לפצל בין החנויות: בוויקטורי ₪${victory}.`), [], 'its part of a split order');
  assert.deepEqual(problems('בוויקטורי חסרים לחם ומוצרלה, והשאר ₪1.23.'), ['price'], 'an invented price stays invented');
});

test('another store on offer can be suggested, but not priced; a store brand is not the store', async () => {
  const { db, cart: saved, view } = await shopper(withVictory, [SHUFERSAL, RAMI_LEVY]);
  const cart = await saved();
  const stores = await findStores(db);
  const problems = (text: string, offered = stores) => answerProblems(text, { cart, language: 'he', message: 'שלום', cartChanged: false, stores: offered });
  const total = view.basket!.totalPriceIls;
  assert.deepEqual(problems(`הסל בשופרסל עולה ₪${total}, ואפשר להוסיף גם את ויקטורי להשוואה.`), []);
  for (const text of [`ויקטורי: ₪${total}`, `הסל עולה ₪${total} בוויקטורי.`, `**ויקטורי** · סך הכול ₪${total}`]) assert.deepEqual(problems(text), ['store'], text);
  assert.deepEqual(problems('אפשר לקנות גם בקרפור.'), ['store'], 'a chain this catalog does not have');

  const branded = structuredClone(cart);
  branded.calculation!.result.recommendedBasket!.items[0]!.products[0]!.productName = 'חלב קרפור 3% 1 ליטר';
  assert.deepEqual(answerProblems(`חלב קרפור ב־₪${total}`, { cart: branded, language: 'he', message: 'שלום', cartChanged: false, stores }), []);
});

test('the summary written without the model names what each store lacks, in the customer’s language', async () => {
  const offers = [...soldAt(VICTORY, both.filter(sells('milk', 'eggs', 'bread'))), ...soldAt(QUIK, both.filter(sells('milk', 'mozzarella')))];
  const { view, cart: saved } = await shopper(offers, [VICTORY, QUIK]);
  const cart = await saved();
  const [victory, quik] = [VICTORY, QUIK].map(storeKey => storeIn(view, storeKey));
  assert.deepEqual(fallbackSummary(cart, 'en').split('\n').slice(0, 4).sort(), [
    'No single store has confirmed products for every item.',
    `Victory: ₪${victory!.available!.totalIls} for 3 of 4 products (missing: mozzarella).`,
    `Quik: ₪${quik!.available!.totalIls} for 2 of 4 products (missing: eggs, bread).`,
    `Only the products that all of these stores have (1): Quik ₪${quik!.sharedTotalIls}, Victory ₪${victory!.sharedTotalIls}.`
  ].sort());
  for (const [language, name, missing] of [['he', 'ויקטורי', 'חסרים: mozzarella'], ['ar', 'فيكتوري', 'الناقص: mozzarella'], ['ru', 'Виктори', 'нет: mozzarella']] as const) {
    const summary = fallbackSummary(cart, language);
    assert.ok(summary.includes(name) && summary.includes(missing), summary);
  }

  const budget = { ...(await (await shopper(both, [SHUFERSAL, RAMI_LEVY])).cart()) };
  const overBudget = await shopper(both, [SHUFERSAL, RAMI_LEVY]);
  await saveCart(overBudget.db, budget.sessionId, (await overBudget.cart()).revision, { ...mutableFields(await overBudget.cart()), budget: { amountIls: 5, exclusive: false }, itemsVersion: 9 });
  await overBudget.edit({ op: 'recalculate' });
  const answer = fallbackSummary(await overBudget.cart(), 'en');
  assert.match(answer, /^The cheapest complete basket costs ₪[\d.]+, over your budget of ₪5\.\n/u);
  assert.doesNotMatch(answer, /No single store|missing|substitutes/u);
});
