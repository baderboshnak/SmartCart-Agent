import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import type { BasketChoiceMode, Cart, CartCalculation, CartItem } from '@/lib/shared/types';
import { calculationForMode } from '@/lib/shopping/basket-mode';
import { applyCartOperations } from '@/lib/shopping/cart-ops';
import { applyUiCartEdit } from '@/lib/shopping/cart-service';
import { toCartView } from '@/lib/shopping/cart-view';
import { CartPipeline } from '@/lib/shopping/pipeline';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher, MATCHING_CODES } from '../helpers/fake-models';
import { cartItem, catalogFixture, referenceItems, STORES } from '../helpers/fixtures';

// Only the offers the controlled matcher accepts: the rest would be rejected and only take time.
const offers = catalogFixture.filter(offer => Object.values(MATCHING_CODES).some(codes => codes.has(offer.productCode)));
const now = new Date('2026-12-30T08:00:00Z');
const other = (mode: BasketChoiceMode): BasketChoiceMode => mode === 'cheapest' ? 'preferences-first' : 'cheapest';
const switchTo = (cart: Cart, mode: BasketChoiceMode) => applyCartOperations(cart, [{ op: 'set_mode', mode }]).cart;

function shop(items: CartItem[], options: { mode?: BasketChoiceMode; budget?: Cart['budget'] } = {}) {
  const fixture = fixtureDb(offers);
  const matcher = createFakeMatcher();
  const cart: Cart = {
    _id: 'cart_mode', sessionId: 'session_mode', revision: 1, itemsVersion: 1, mode: options.mode ?? 'cheapest', budget: options.budget ?? null,
    items, recipePlans: [], selectedStoreKey: null, calculation: null, createdAt: now, updatedAt: now, expiresAt: now
  };
  const calculate = (target: Cart) => new CartPipeline({ db: fixture.db, matcher: { callModel: matcher.callModel, model: 'fake' } }).calculate(target);
  return { ...fixture, cart, calculate };
}

/** Everything the calculation says, without when it was made and how much was checked: a reused basket is checked once, not as two copies. */
function comparable({ calculatedAt: _at, durationMs: _ms, verification: { passed, failures }, ...calculation }: CartCalculation) {
  return JSON.parse(JSON.stringify({ ...calculation, verification: { passed, failures } })) as Record<string, unknown>;
}

const withoutPreferences = (item: CartItem) => ({
  ...item, preferences: [], constraintEvidence: item.constraintEvidence.filter(entry => entry.type === 'REQUIREMENT')
});
const milk = referenceItems()[0]!;
/** Tnuva milk is cheapest in one store and plain milk in the other, so each mode splits this list differently. */
const twoMilks = [milk, { ...withoutPreferences(milk), id: 'itm_any_milk' }, referenceItems()[1]!];
const lists: Array<[string, CartItem[], Cart['budget']?]> = [
  ['the reference list', referenceItems()],
  ['no preferences', referenceItems().map(withoutPreferences)],
  ['the same product twice', twoMilks],
  ['one product', [milk]],
  ['a budget only the cheaper baskets fit', referenceItems(), { amountIls: 68, exclusive: false }],
  ['a budget nothing fits', referenceItems(), { amountIls: 10, exclusive: true }],
  ['two alternatives', [
    { ...milk, choiceGroup: 'grp' }, cartItem({ product: 'bread', searchTerms: ['לחם'], quantity: { amount: 500, unit: 'g' }, choiceGroup: 'grp' }),
    referenceItems()[1]!
  ]],
  ['a product no store has', [...referenceItems(), cartItem({ product: 'dragon fruit', searchTerms: ['פיטאיה'], quantity: { amount: 1, unit: 'units' } })]]
];

describe('changing between cheapest and preferences first', () => {
  test('gives exactly what comparing the stores again gives, in both directions', async () => {
    let differentBaskets = 0;
    let splits = 0;
    for (const [name, items, budget] of lists) {
      const { cart, calculate, db } = shop(items, { budget });
      await calculate(cart); // Later calculations reuse these product checks, so their counters agree.
      for (const mode of ['cheapest', 'preferences-first'] as const) {
        const start = { ...cart, mode };
        const priced = { ...start, calculation: await calculate(start) };
        const next = switchTo(priced, other(mode));
        const switched = await calculationForMode(db, priced, next);
        assert.ok(switched, `${name}: ${mode} was reused`);
        const again = await calculate(next);
        assert.deepEqual(comparable(switched), comparable(again), `${name}: from ${mode}`);
        if (again.result.recommendedBasket?.totalPriceIls !== priced.calculation.result.recommendedBasket?.totalPriceIls) differentBaskets++;
        if (again.split) splits++;

        // Changing back returns to where it started.
        const back = switchTo({ ...next, calculation: switched }, mode);
        const { itemsVersion: _version, ...restored } = comparable((await calculationForMode(db, { ...next, calculation: switched }, back))!);
        const { itemsVersion: _first, ...original } = comparable(priced.calculation);
        assert.deepEqual(restored, original, `${name}: back to ${mode}`);
      }
    }
    assert.ok(differentBaskets > 0, 'the lists cover modes with different baskets');
    assert.ok(splits > 0, 'the lists cover a basket split between stores');
  });

  test('a split that is the same in both modes is stored once', async () => {
    const plain = shop(referenceItems().map(withoutPreferences));
    const calculation = await plain.calculate(plain.cart);
    assert.ok(calculation.split);
    assert.equal(calculation.otherSplit, 'same');
    const preferred = shop(twoMilks);
    const withPreference = await preferred.calculate(preferred.cart);
    assert.ok(withPreference.split && withPreference.otherSplit && withPreference.otherSplit !== 'same');
    assert.equal(withPreference.otherSplit.mode, 'preferences-first');
    assert.ok(withPreference.otherSplit.totalPriceIls > withPreference.split.totalPriceIls);
  });

  test('compares the stores again when a price changed, the prices are old or the other choice was never saved', async () => {
    const { cart, calculate, db, tables } = shop(referenceItems());
    const priced = { ...cart, calculation: await calculate(cart) };
    const next = switchTo(priced, 'preferences-first');
    const attempt = (calculation: CartCalculation) => calculationForMode(db, { ...priced, calculation }, next);
    assert.ok(await attempt(priced.calculation));

    const { otherSplit: _missing, ...older } = priced.calculation;
    assert.equal(await attempt(older), null);
    assert.equal(await attempt({ ...priced.calculation, calculatedAt: new Date(Date.now() - 16 * 60_000) }), null);
    assert.equal(await attempt({ ...priced.calculation, itemsVersion: 0 }), null);
    assert.equal(await attempt({ ...priced.calculation, verification: { ...priced.calculation.verification, passed: false } }), null);

    const bought = priced.calculation.result.preferencesFirstBasket!.items[0]!.products[0]!.productId;
    const record = tables.get('products')!.find(product => product._id === bought) as { pricing: { listedPriceIls: number } };
    record.pricing.listedPriceIls += 1;
    assert.equal(await attempt(priced.calculation), null);
  });

  test('the cart button saves the change and its prices together, with no product search', async () => {
    const { db, timing } = shop([]);
    const matcher = createFakeMatcher();
    const sessionId = 'session_switch';
    const empty = await getOrCreateCart(db, sessionId);
    await saveCart(db, sessionId, empty.revision, { ...mutableFields(empty), items: referenceItems(), itemsVersion: 1 });
    const edit = (expectedRevision: number, operation: Parameters<typeof applyUiCartEdit>[2]['operation'], callModel: typeof matcher.callModel | null) =>
      applyUiCartEdit(db, sessionId, { expectedRevision, operation, deferPrices: true }, { matcher: { callModel, model: 'fake' } });
    const { cart: priced } = await edit(1, { op: 'recalculate' }, matcher.callModel);
    const before = toCartView(priced);
    const [products, checks] = [timing.productQueries, timing.cacheLookups];

    const { cart, recalculationError } = await edit(priced.revision, { op: 'set_mode', mode: 'preferences-first' }, null);
    assert.equal(recalculationError, null);
    const view = toCartView(cart);
    assert.equal(view.status, 'COMPLETE');
    assert.equal(view.revision, before.revision + 1, 'one save');
    assert.equal(view.mode, 'preferences-first');
    assert.deepEqual({ total: view.basket?.totalPriceIls, store: view.basket?.storeName },
      { total: before.basketChoices!['preferences-first']!.totalPriceIls, store: before.basketChoices!['preferences-first']!.storeName });
    assert.equal(timing.cacheLookups, checks, 'no product was checked again');
    assert.equal(timing.productQueries - products, 2, 'only the availability check and the price check');

    // A chosen store stays chosen.
    const { cart: chosen } = await edit(cart.revision, { op: 'select_store', storeKey: STORES.shufersal }, null);
    const { cart: cheaper } = await edit(chosen.revision, { op: 'set_mode', mode: 'cheapest' }, null);
    assert.equal(toCartView(cheaper).basket?.storeKey, STORES.shufersal);
    assert.equal(toCartView(cheaper).status, 'COMPLETE');
  });
});
