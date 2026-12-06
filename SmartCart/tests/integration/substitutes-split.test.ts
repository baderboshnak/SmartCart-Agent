import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { basketTransferLines } from '@/lib/checkout/service';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { createSession } from '@/lib/db/sessions.repository';
import { ValidationError } from '@/lib/shared/errors';
import { applyUiCartEdit } from '@/lib/shopping/cart-service';
import { toCartView } from '@/lib/shopping/cart-view';
import { itemSubstitutes } from '@/lib/shopping/substitutions';
import { exploreProducts } from '@/lib/shopping/search';
import { setStoreSearchForTests } from '@/lib/catalog/supplier-search';
import { cartItem, referenceItems, STORES } from '../helpers/fixtures';
import { createFakeMatcher } from '../helpers/fake-models';
import { createTestDatabase, databaseSkipReason, type TestDatabase } from '../helpers/test-db';

describe('substitutes and baskets split between stores', { skip: databaseSkipReason }, () => {
  let testDb: TestDatabase;
  const matcher = createFakeMatcher();
  const deps = () => ({ matcher: { callModel: matcher.callModel, model: 'fake-matcher' } });
  before(async () => { testDb = await createTestDatabase({ seed: true }); });
  after(async () => { await testDb?.cleanup(); });

  async function cartWith(items: ReturnType<typeof referenceItems>) {
    const { session } = await createSession(testDb.db);
    const empty = await getOrCreateCart(testDb.db, session._id);
    await saveCart(testDb.db, session._id, empty.revision, { ...mutableFields(empty), items, itemsVersion: 1 });
    const priced = await applyUiCartEdit(testDb.db, session._id, { expectedRevision: 1, operation: { op: 'recalculate' } }, deps());
    assert.equal(priced.recalculationError, null);
    return { sessionId: session._id, cart: priced.cart };
  }

  test('when no store has everything, the list can be split between stores and sent per store', async () => {
    // Chocolate only Shufersal sells, sourdough bread only Rami Levy sells.
    const { sessionId, cart } = await cartWith([
      cartItem({ id: 'itm_choc', product: 'chocolate', searchTerms: ['שוקולד'], catalogProductCode: '4820005192946', quantity: { amount: 2, unit: 'pack' } }),
      cartItem({ id: 'itm_bread', product: 'bread', searchTerms: ['לחם'], catalogProductCode: '2608509', quantity: { amount: 3, unit: 'pack' } })
    ]);
    const view = toCartView(cart);
    assert.equal(view.status, 'NO_COMPLETE_BASKET');
    assert.ok(view.split, 'a split basket is offered');
    assert.equal(view.split.totalPriceIls, 69.2);
    assert.equal(view.split.storeNames.length, 2);
    assert.equal(cart.calculation?.verification.passed, true);

    const split = await applyUiCartEdit(testDb.db, sessionId, { expectedRevision: cart.revision, operation: { op: 'select_store', storeKey: 'split' } }, deps());
    const shown = toCartView(split.cart);
    assert.equal(shown.status, 'COMPLETE');
    assert.equal(shown.basket?.isSplit, true);
    assert.equal(shown.basket?.totalPriceIls, 69.2);
    assert.equal(shown.basketChoices?.cheapest?.totalPriceIls, 69.2);
    assert.equal(shown.basketChoices?.['preferences-first']?.totalPriceIls, 69.2);
    assert.deepEqual(shown.basket?.parts.map(part => part.storeKey).sort(), [STORES.ramiLevy, STORES.shufersal].sort());
    assert.equal(shown.basket?.lines.find(line => line.itemId === 'itm_choc')?.storeKey, STORES.shufersal);
    assert.equal(shown.basket?.lines.find(line => line.itemId === 'itm_bread')?.storeKey, STORES.ramiLevy);

    // Each supplier receives the exact product and package count in its part of the cart.
    const shufersal = basketTransferLines(split.cart, STORES.shufersal);
    const ramiLevy = basketTransferLines(split.cart, STORES.ramiLevy);
    assert.equal(shufersal.retailer, 'shufersal');
    assert.equal(ramiLevy.retailer, 'rami_levy');
    assert.deepEqual(shufersal.lines.map(line => [line.productCode, line.packageCount]), [['4820005192946', 2]]);
    assert.deepEqual(ramiLevy.lines.map(line => [line.productCode, line.packageCount]), [['2608509', 3]]);
    const ramiImport = shown.basket?.parts.find(part => part.storeKey === STORES.ramiLevy)?.ramiLevyBasketUrl;
    assert.ok(ramiImport);
    assert.equal(new URL(ramiImport).searchParams.get('items'), '2608509,3');
    assert.throws(() => basketTransferLines(split.cart, 'rami_levy:1:1:999'), ValidationError);
    assert.throws(() => basketTransferLines(split.cart), ValidationError);

    // Back to one store.
    const single = await applyUiCartEdit(testDb.db, sessionId, { expectedRevision: split.cart.revision, operation: { op: 'select_store', storeKey: null } }, deps());
    assert.equal(toCartView(single.cart).status, 'NO_COMPLETE_BASKET');
  });

  test('any line can take a substitute, found from suggestions or the customer\'s own words, and be reset', async () => {
    const [milk] = referenceItems();
    const { sessionId, cart } = await cartWith([milk!]);

    const suggestions = await itemSubstitutes(testDb.db, cart, { itemId: 'itm_milk', storeKey: STORES.ramiLevy });
    assert.equal(suggestions.storeKey, STORES.ramiLevy);
    assert.ok(suggestions.substitutes.length > 0);
    assert.ok(suggestions.stores.some(store => store.storeKey === STORES.shufersal));
    // Suggestions that keep every requirement come first; the current product is marked.
    assert.equal(suggestions.substitutes[0]!.current, true);
    const unmet = suggestions.substitutes.map(option => option.unmetRequirements.length);
    assert.equal(unmet[1], 0);
    assert.deepEqual(unmet, [...unmet].sort((x, y) => x - y), 'products that keep every requirement come before the rest');

    // Asking for something else in words finds it, labelled with the requirement it does not meet.
    const typed = await itemSubstitutes(testDb.db, cart, { itemId: 'itm_milk', storeKey: STORES.ramiLevy, query: 'חלב תנובה 1%' });
    const onePercent = typed.substitutes.find(option => option.id === `${STORES.ramiLevy}:7290000042435`);
    assert.ok(onePercent, '1% milk is offered, labelled as not meeting 3%');
    assert.deepEqual(onePercent.unmetRequirements, ['3%']);

    const spoken = await itemSubstitutes(testDb.db, cart, { itemId: 'itm_milk', storeKey: STORES.ramiLevy, query: 'אני רוצה חלב תנובה' });
    assert.ok(spoken.substitutes.length > 0);
    assert.ok(spoken.substitutes.every(option => option.name.includes('חלב')));

    const picked = await applyUiCartEdit(testDb.db, sessionId, {
      expectedRevision: cart.revision, operation: { op: 'replace_catalog_product', itemId: 'itm_milk', productId: onePercent.id }
    }, deps());
    const item = picked.cart.items[0]!;
    assert.equal(item.catalogProductCode, '7290000042435');
    assert.deepEqual(item.requirements, []);
    assert.deepEqual(item.original?.requirements, ['3%']);
    assert.equal(picked.cart.calculation?.verification.passed, true);
    const pickedView = toCartView(picked.cart);
    assert.equal(pickedView.items[0]!.picked, true);
    assert.equal(pickedView.items[0]!.originalProduct, 'milk');
    assert.deepEqual(pickedView.basket?.lines[0]!.products.map(product => product.productId).every(id => id.endsWith(':7290000042435')), true);

    const reset = await applyUiCartEdit(testDb.db, sessionId, {
      expectedRevision: picked.cart.revision, operation: { op: 'reset_catalog_product', itemId: 'itm_milk' }
    }, deps());
    const restored = reset.cart.items[0]!;
    assert.equal(restored.catalogProductCode, undefined);
    assert.equal(restored.product, 'milk');
    assert.deepEqual(restored.requirements, ['3%']);
    assert.equal(restored.original, undefined);
  });

  test('the store website search order decides which products come first', async () => {
    const [milk] = referenceItems();
    const { cart } = await cartWith([milk!]);
    const before = await itemSubstitutes(testDb.db, cart, { itemId: 'itm_milk', storeKey: STORES.ramiLevy, query: 'חלב' });
    const target = before.substitutes.filter(option => !option.current).at(-1)!;
    const code = target.id.split(':').at(-1)!;
    // The store's search puts this product first; SmartCart follows.
    setStoreSearchForTests(async retailer => retailer === 'rami_levy' ? [code] : []);
    try {
      const after = await itemSubstitutes(testDb.db, cart, { itemId: 'itm_milk', storeKey: STORES.ramiLevy, query: 'חלב' });
      assert.equal(after.substitutes.filter(option => !option.current)[0]!.id, target.id);
      const explored = await exploreProducts(testDb.db, ['חלב'], { storeKeys: [STORES.ramiLevy] });
      assert.equal(explored.results[0]!.id, target.id);
    } finally {
      setStoreSearchForTests(async () => []);
    }
  });
});
