import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { answerProblems } from '@/lib/agent/answer-check';
import { fallbackSummary } from '@/lib/agent/agent';
import { importCatalog } from '@/lib/catalog/import';
import { setStoreSearchForTests } from '@/lib/catalog/supplier-search';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { createSession } from '@/lib/db/sessions.repository';
import { applyUiCartEdit } from '@/lib/shopping/cart-service';
import { summarizeCalculationForAgent, toCartView } from '@/lib/shopping/cart-view';
import { cartItem, catalogFixture, STORES } from '../helpers/fixtures';
import { createFakeMatcher } from '../helpers/fake-models';
import { createTestDatabase, databaseSkipReason, type TestDatabase } from '../helpers/test-db';

const REQUEST = 'נייר טואלט פיור קלין';
const PRICE_LIST_NAME = 'נייר טואלט לילי פיור30גל';
const PRODUCT_ID = `${STORES.shufersal}:7290000190853`;

describe('a product the price list names differently from the store website', { skip: databaseSkipReason }, () => {
  let testDb: TestDatabase;
  // The matcher rejects every toilet paper, as Gemini did for this request.
  const matcher = createFakeMatcher({ identity: () => false });
  const deps = () => ({ matcher: { callModel: matcher.callModel, model: 'fake-matcher' } });

  before(async () => {
    testDb = await createTestDatabase();
    const template = catalogFixture.find(record => record.retailer === 'shufersal')!;
    const { manufacturer: _manufacturer, ...rest } = template;
    await importCatalog(testDb.db, [
      { ...rest, _id: PRODUCT_ID, productCode: '7290000190853', name: PRICE_LIST_NAME, package: { quantity: 517, unit: 'm', isWeighted: false }, pricing: { ...template.pricing, listedPriceIls: 42.9 } },
      { ...rest, _id: `${STORES.shufersal}:7290000262031`, productCode: '7290000262031', name: 'נייר טואלט מולט 32 גליל', package: { quantity: 528, unit: 'm', isWeighted: false }, pricing: { ...template.pricing, listedPriceIls: 32.9 } }
    ], { sourceFile: 'store-names.json', sourceSha256: '0'.repeat(64) });
  });
  after(async () => {
    setStoreSearchForTests(async () => []);
    await testDb?.cleanup();
  });

  async function priced() {
    const { session } = await createSession(testDb.db);
    const empty = await getOrCreateCart(testDb.db, session._id);
    const items = [cartItem({ id: 'itm_paper', product: REQUEST, sourceText: REQUEST, searchTerms: ['נייר טואלט', REQUEST], quantity: { amount: 1, unit: 'pack' } })];
    await saveCart(testDb.db, session._id, empty.revision, { ...mutableFields(empty), items, mode: 'cheapest', itemsVersion: 1 });
    const result = await applyUiCartEdit(testDb.db, session._id, { expectedRevision: 1, operation: { op: 'recalculate' } }, deps());
    assert.equal(result.recalculationError, null);
    return result.cart;
  }

  test('without a website match it says the product was not identified, never that it is out of stock', async () => {
    setStoreSearchForTests(async () => []);
    const cart = await priced();
    assert.equal(toCartView(cart).status, 'NO_COMPLETE_BASKET');
    const summary = summarizeCalculationForAgent(cart);
    assert.ok('items' in summary);
    assert.match(summary.items[0]!.notIdentified ?? '', /not stock information/u);
    assert.deepEqual(summary.items[0]!.closestProducts, [PRICE_LIST_NAME]);

    const problems = (text: string) => answerProblems(text, { cart, language: 'he', message: REQUEST, cartChanged: true, stores: [] });
    assert.deepEqual(problems('הוספתי את הנייר טואלט לעגלה. שמתי לב שנייר טואלט פיור קלין אינו זמין כרגע במלאי באף אחד מהסניפים שלנו.'), ['stock']);
    assert.deepEqual(problems('הוספתי לעגלה, אבל המוצר אזל.'), ['stock']);
    assert.deepEqual(problems('הוספתי לעגלה, אבל לא הצלחתי לזהות את המוצר. אני לא יודע אם הוא במלאי.'), []);

    const answer = fallbackSummary(cart, 'he');
    assert.ok(answer.includes(`לא הצלחתי לזהות את "${REQUEST}"`), answer);
    assert.ok(answer.includes(PRICE_LIST_NAME), answer);
    assert.deepEqual(problems(answer), []);
  });

  test('the website name completes the basket, even though the rejection was already saved', async () => {
    const calls = matcher.stats.calls;
    setStoreSearchForTests(async retailer => retailer === 'shufersal' ? [{ code: 'P_190853', name: REQUEST, brand: 'לילי', size: '30 גלילים' }] : []);
    const cart = await priced();
    assert.equal(matcher.stats.calls, calls, 'the saved decisions were reused');
    assert.equal(cart.calculation?.verification.passed, true, cart.calculation?.verification.failures.join('\n'));
    const view = toCartView(cart);
    assert.equal(view.status, 'COMPLETE');
    assert.equal(view.basket?.totalPriceIls, 42.9);
    assert.deepEqual(cart.calculation?.result.recommendedBasket?.items[0]?.products.map(product => product.productId), [PRODUCT_ID]);
  });
});
