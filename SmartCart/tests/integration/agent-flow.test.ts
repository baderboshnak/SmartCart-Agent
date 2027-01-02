import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { runShoppingAgent } from '@/lib/agent/agent';
import type { AgentEvent } from '@/lib/agent/events';
import type { AgentModel } from '@/lib/agent/gemini';
import type { MealPhoto } from '@/lib/shared/meal-photo';
import { formAnswer } from '@/lib/shared/question-form';
import { toProductDocument } from '@/lib/catalog/normalize';
import { getCart, getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { collections } from '@/lib/db/mongodb';
import { createSession } from '@/lib/db/sessions.repository';
import { archiveCart, listShoppingMemory } from '@/lib/db/shopping-memory.repository';
import { getToppingPoll, toppingPollView, voteForTopping } from '@/lib/db/topping-polls.repository';
import { selectBasket } from '@/lib/shopping/optimizer';
import { toCartView } from '@/lib/shopping/cart-view';
import { CartPipeline } from '@/lib/shopping/pipeline';
import type { PromotionLookup } from '@/lib/shopping/basket-promotions';
import { stockAlternatives } from '@/lib/shopping/stock-alternatives';
import { substituteChoice } from '@/lib/shopping/substitutions';
import { importToppingPoll } from '@/lib/shopping/topping-poll';
import { cartItem, record, referenceItems, STORES } from '../helpers/fixtures';
import { cartFromInstruction, createFakeMatcher, functionCallTurn, lastToolResponses, MATCHING_CODES, scriptedModel, textTurn } from '../helpers/fake-models';
import { createTestDatabase, databaseSkipReason, type TestDatabase } from '../helpers/test-db';

const REQUEST = 'I want 2 liters of 3% milk, preferably Tnuva, 12 eggs, 500 grams of bread, and 500 grams of shredded mozzarella';
const REQUEST_TEXT = '2 liters of 3% milk, preferably Tnuva, 12 eggs, 500 grams of bread, and 500 grams of shredded mozzarella';
const MILK = {
  sourceText: '2 liters of 3% milk, preferably Tnuva', product: 'milk', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'l' },
  constraintEvidence: [{ type: 'REQUIREMENT', kind: 'OTHER', sourceText: '3%' }, { type: 'PREFERENCE', kind: 'BRAND', sourceText: 'Tnuva' }]
};
const ITEMS = [
  MILK,
  { sourceText: '12 eggs', product: 'eggs', coreSearchTerm: 'ביצים', quantity: { amount: 12, unit: 'units' } },
  { sourceText: '500 grams of bread', product: 'bread', coreSearchTerm: 'לחם', quantity: { amount: 500, unit: 'g' } },
  { sourceText: '500 grams of shredded mozzarella', product: 'mozzarella', coreSearchTerm: 'מוצרלה', quantity: { amount: 500, unit: 'g' },
    constraintEvidence: [{ type: 'REQUIREMENT', kind: 'OTHER', sourceText: 'shredded' }] }
];

describe('agent end to end with MongoDB and a scripted Gemini', { skip: databaseSkipReason }, () => {
  let testDb: TestDatabase;
  const matcher = createFakeMatcher();
  before(async () => { testDb = await createTestDatabase({ seed: true }); });
  after(async () => { await testDb?.cleanup(); });

  async function send(sessionId: string, message: string, model: AgentModel, options?: {
    photo?: MealPhoto; via?: 'voice'; matcher?: ReturnType<typeof createFakeMatcher>; promotionLookup?: PromotionLookup
  }) {
    const events: AgentEvent[] = [];
    const unfinished: Promise<unknown>[] = [];
    const result = await runShoppingAgent({
      db: testDb.db, sessionId, message, model, photo: options?.photo, via: options?.via, matcher: { callModel: (options?.matcher ?? matcher).callModel, model: 'fake-matcher' },
      promotionLookup: options?.promotionLookup, emit: event => events.push(event), signal: new AbortController().signal, limits: { retryDelayMs: 5 },
      defer: work => { unfinished.push(work); }
    });
    await Promise.all(unfinished);
    return { result, events, cart: (await getCart(testDb.db, sessionId))! };
  }

  test('a shared tortilla line covers two meals with one six-piece package', async () => {
    const { session } = await createSession(testDb.db);
    const code = '7299000000019';
    const recordId = `${STORES.shufersal}:${code}`;
    await collections.products(testDb.db).insertOne(toProductDocument({
      ...record(`${STORES.shufersal}:7290001201572`), _id: recordId, productCode: code, name: 'טורטיות חיטה 6 יחידות',
      package: { quantity: 6, unit: 'units', isWeighted: false }, pricing: { listedPriceIls: 9.5 }
    }, { sourceFile: 'test-menu', sourceSha256: 'synthetic', now: new Date() }));
    const menuMatcher = createFakeMatcher({ codes: { ...MATCHING_CODES, טורטיות: new Set([code]) } });
    const request = 'תכנן תפריט אחד עם טורטיות לשתי ארוחות';
    const ingredient = (amount: number) => ({ name: 'טורטיות', coreSearchTerm: 'טורטיות', quantity: { amount, unit: 'units' } });
    const result = await send(session._id, request, scriptedModel([
      functionCallTurn([{ name: 'addMealMenu', args: { requestText: request, title: 'תפריט טורטיות', servings: 2, servingsSource: 'ASSUMED',
        meals: [{ dish: 'טורטיות ממולאות', ingredients: [ingredient(2)] }, { dish: 'קסדייה', ingredients: [ingredient(4)] }]
      } }]), functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('חבילת טורטיות אחת מספיקה לשתי הארוחות.')
    ]), { matcher: menuMatcher });
    assert.equal(result.cart.items.length, 1, JSON.stringify(result.events.filter(event => event.type === 'tool.completed')));
    assert.deepEqual(result.cart.items[0]!.quantity, { amount: 6, unit: 'units' });
    assert.deepEqual(result.cart.items[0]!.mealUses, ['טורטיות ממולאות', 'קסדייה']);
    assert.deepEqual(toCartView(result.cart).items[0]!.mealUses, ['טורטיות ממולאות', 'קסדייה']);
    assert.equal(selectBasket(result.cart).basket?.items[0]?.packageCount, 1);
    assert.equal(selectBasket(result.cart).basket?.totalPriceIls, 9.5);
  });

  async function addMealOffers(offers: Array<{ code: string; name: string; amount: number; unit: string; price: number }>) {
    await collections.products(testDb.db).insertMany(offers.map(({ code, name, amount, unit, price }) => toProductDocument({
      ...record(`${STORES.shufersal}:7290001201572`),
      _id: `${STORES.shufersal}:${code}`, productCode: code, name,
      package: { quantity: amount, unit, isWeighted: false }, pricing: { listedPriceIls: price }
    }, { sourceFile: 'test-meal-offers', sourceSha256: 'synthetic', now: new Date() })));
  }

  test('the move-in basket excludes owned essentials and revises the same plan for appliances', async () => {
    const { session } = await createSession(testDb.db);
    const products = [
      ['שקיות אשפה', '7299000000309'], ['ספוג לכלים', '7299000000316'], ['נוזל כלים', '7299000000323'],
      ['טבליות למדיח', '7299000000330'], ['חומר ניקוי רב־תכליתי', '7299000000347'], ['מגבות נייר', '7299000000354']
    ] as const;
    await addMealOffers(products.map(([name, code]) => ({
      code,
      name: name.replace('ספוג לכלים', 'ספוג כלים').replace('חומר ניקוי רב־תכליתי', 'מנקה רב תכליתי') + ' 1 יחידה',
      amount: 1, unit: 'units', price: 8
    })));
    const householdMatcher = createFakeMatcher({ codes: Object.fromEntries(products.map(([name, code]) => [name, new Set([code])])) });
    const requestText = 'תעשה לי סל כניסה לדירה. יש לי רק נייר טואלט וסבון ידיים.';
    const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
    const first = await send(session._id, requestText, scriptedModel([
      functionCallTurn([{ name: 'setMoveInBasket', args: { requestText, owned: [
        { supply: 'toiletPaper', present: true, quote: 'יש לי רק נייר טואלט וסבון ידיים' },
        { supply: 'handSoap', present: true, quote: 'יש לי רק נייר טואלט וסבון ידיים' }
      ] } }]), optimize, textTurn('סידרתי סל ליום הראשון בדירה.')
    ]), { matcher: householdMatcher });
    assert.equal(first.cart.recipePlans.length, 1);
    assert.ok(first.cart.items.some(item => item.product === 'נוזל כלים'));
    assert.ok(first.cart.items.some(item => item.product === 'שקיות אשפה'));
    assert.ok(first.cart.items.some(item => item.product === 'ספוג לכלים'));
    assert.ok(first.cart.items.every(item => !['נייר טואלט', 'סבון ידיים'].includes(item.product)));
    const original = first.cart.recipePlans[0]!;
    const handpicked = referenceItems()[0]!;
    const sponge = first.cart.items.find(item => item.product === 'ספוג לכלים')!;
    const editedItems = first.cart.items.map(item => item.id === sponge.id ? { ...item, quantity: { amount: 2, unit: 'pack' } } : item);
    await saveCart(testDb.db, session._id, first.cart.revision, { ...mutableFields(first.cart), items: [...editedItems, handpicked], itemsVersion: first.cart.itemsVersion + 1 });
    const correction = 'בעצם יש מדיח ואין מכונת כביסה';
    const next = await send(session._id, correction, scriptedModel([
      functionCallTurn([{ name: 'setMoveInBasket', args: { requestText: correction, planId: original.id,
        dishwasher: { present: true, quote: 'יש מדיח' }, washingMachine: { present: false, quote: 'אין מכונת כביסה' }
      } }]), optimize, textTurn('עברתי לטבליות למדיח והשארתי את הספוג.')
    ]), { matcher: createFakeMatcher({ codes: { ...MATCHING_CODES, ...Object.fromEntries(products.map(([name, code]) => [name, new Set([code])])) } }) });
    assert.equal(next.cart.recipePlans.length, 1);
    assert.equal(next.cart.recipePlans[0]?.id, original.id);
    assert.deepEqual(next.cart.recipePlans[0]?.moveIn, { language: 'he', owned: ['toiletPaper', 'handSoap'], dishwasher: true, washingMachine: false });
    assert.ok(next.cart.items.some(item => item.product === 'טבליות למדיח'));
    assert.ok(next.cart.items.every(item => !['נוזל כלים', 'חומר כביסה', 'נייר טואלט', 'סבון ידיים'].includes(item.product)));
    assert.ok(next.cart.items.some(item => item.id === handpicked.id));
    assert.ok(next.cart.items.some(item => item.id === sponge.id));
    assert.equal(toCartView(next.cart).recipePlans[0]?.ingredients.find(item => item.name === sponge.product)?.quantityLabel, '2 pack');
  });

  test('receipt review carries order evidence across photos and reports the actual 7.80 ILS difference', async () => {
    const { session } = await createSession(testDb.db);
    const photo: MealPhoto = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=' };
    const ask = 'תעבור על הקבלה שלי. משהו במחיר מרגיש לי מוזר.';
    const initial = await send(session._id, ask, scriptedModel([
      functionCallTurn([{ name: 'reviewReceipt', args: { requestText: ask } }])
    ]));
    assert.match(initial.result.message.content, /אישור ההזמנה/u);
    const orderText = 'הנה ההזמנה';
    const order = await send(session._id, orderText, scriptedModel([model => {
      assert.deepEqual(model.tools.map(tool => tool.name), ['reviewReceipt']);
      return functionCallTurn([{ name: 'reviewReceipt', args: { requestText: orderText, order: {
        orderNumber: '42', lines: [{ name: 'קפה', barcode: '1234567', quantity: 2, promotion: { label: '2 ב־20', quantity: 2, totalIls: 20 } }]
      } } }]);
    }]), { photo });
    assert.match(order.result.message.content, /צרפו את הקבלה/u);
    const receiptText = 'הנה צילום החיוב';
    const final = await send(session._id, receiptText, scriptedModel([model => {
      assert.match(model.systemInstruction, /2 ב־20/u);
      return functionCallTurn([{ name: 'reviewReceipt', args: { requestText: receiptText, receipt: {
        orderNumber: '42', lines: [{ name: 'קפה', barcode: '1234567', quantity: 2, unitPriceIls: 13.9 }]
      } } }]);
    }]), { photo });
    assert.match(final.result.message.content, /20\.00[\s\S]*27\.80[\s\S]*13\.90[\s\S]*7\.80/u);
    assert.equal(final.cart.revision, initial.cart.revision);
  });

  test('a priced basket automatically displays the alternative bundle while keeping the requested quantity', async () => {
    const { session } = await createSession(testDb.db);
    const requested = '1 pack of eggs';
    const lookup: PromotionLookup = async (_db, basket) => ({
      store: 'Rami Levy · store 331', basis: 'website',
      products: new Map(basket.items.flatMap(line => line.products.map(product =>
        [product.productId, { pricing: { listedPriceIls: 10 }, deals: [{ quantity: 2, totalIls: 14, limit: 1, label: '2 for 14' }] }])))
    });
    const checked = await send(session._id, `Add ${requested}`, scriptedModel([
      functionCallTurn([{ name: 'addItems', args: { requestText: requested, items: [{
        sourceText: requested, product: 'eggs', coreSearchTerm: 'ביצים', quantity: { amount: 1, unit: 'pack' }
      }] } }]), functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('I added the eggs.')
    ]), { promotionLookup: lookup });
    assert.deepEqual(checked.cart.items[0]?.quantity, { amount: 1, unit: 'pack' });
    assert.match(checked.result.message.content, /10\.00[\s\S]*14\.00[\s\S]*7\.00[\s\S]*4\.00/u);
    assert.ok(checked.events.some(event => event.type === 'tool.completed' && event.tool === 'compareBasketPromotions' && event.status === 'ok'));
  });

  test('a taco bar keeps a mild vegan base and separate toppings in one basket', async () => {
    const { session } = await createSession(testDb.db);
    const tortilla = '7299000000040';
    const plainTortilla = '7299000000057';
    const vegetable = '7299000000064';
    const beans = '7299000000071';
    const pepper = '7299000000088';
    await addMealOffers([
      { code: tortilla, name: 'טורטיות טבעוני 8 יחידות', amount: 8, unit: 'units', price: 10 },
      { code: plainTortilla, name: 'טורטיות חיטה 8 יחידות', amount: 8, unit: 'units', price: 6 },
      { code: vegetable, name: 'עגבניות 500 גרם', amount: 500, unit: 'g', price: 7 },
      { code: beans, name: 'שעועית שחורה 400 גרם', amount: 400, unit: 'g', price: 8 },
      { code: pepper, name: 'פלפל חריף 100 גרם', amount: 100, unit: 'g', price: 4 }
    ]);
    const request = 'תכנן בר טאקו ל-4 אנשים, אחד טבעוני, אחת לא אוכלת חריף והשאר זורמים';
    const ingredient = (name: string, amount: number, unit = 'g') => ({ name, coreSearchTerm: name, quantity: { amount, unit } });
    const base = { dish: 'בסיס לכולם', servingGroup: 'sharedBase', ingredients: [ingredient('טורטיות', 8, 'units'), ingredient('עגבניות', 400)] };
    const topping = { dish: 'פלפל חריף בצד', servingGroup: 'separateTopping', ingredients: [ingredient('פלפל חריף', 80)] };
    const beanTopping = { dish: 'מילוי שעועית', servingGroup: 'separateTopping', ingredients: [ingredient('שעועית שחורה', 400)] };
    const add = (meals: unknown[]) => functionCallTurn([{ name: 'addMealMenu', args: {
      requestText: request, title: 'בר טאקו', servings: 4, servingsSource: 'EXPLICIT', meals
    } }]);
    const response = await send(session._id, request, scriptedModel([
      add([{ ...base, ingredients: [...base.ingredients, ingredient('פלפל חריף', 80)] }, beanTopping]),
      model => {
        assert.match(String(lastToolResponses(model)[0]?.response.error), /spicy ingredients/u);
        return add([base, topping, beanTopping]);
      },
      functionCallTurn([{ name: 'optimizeBasket', args: {} }]),
      textTurn('מגישים טורטיות ועגבניות לכולם, ומניחים את השעועית והפלפל החריף בקערות נפרדות.')
    ]), { matcher: createFakeMatcher({ codes: {
      טורטיות: new Set([tortilla, plainTortilla]), עגבניות: new Set([vegetable]),
      'שעועית שחורה': new Set([beans]), 'פלפל חריף': new Set([pepper])
    } }) });
    assert.deepEqual(response.cart.items.map(item => item.servingGroup), ['sharedBase', 'sharedBase', 'separateTopping', 'separateTopping']);
    assert.deepEqual(response.cart.items[0]?.quantity, { amount: 8, unit: 'units' });
    assert.equal(toCartView(response.cart).items[0]?.servingGroup, 'sharedBase');
    assert.deepEqual(response.cart.items[0]?.requirements, ['טבעוני']);
    assert.equal(selectBasket(response.cart).basket?.items[0]?.products[0]?.productCode, tortilla);
    assert.equal(selectBasket(response.cart).basket?.totalPriceIls, 29);
  });

  test('a travel breakfast keeps evening preparation and prices only the specified drink container', async () => {
    const { session } = await createSession(testDb.db);
    const carton = '7299000000095';
    const generic = '7299000000101';
    await addMealOffers([
      { code: carton, name: 'מיץ תפוחים קרטון 250 מ״ל', amount: 250, unit: 'ml', price: 4 },
      { code: generic, name: 'מיץ תפוחים 250 מ״ל', amount: 250, unit: 'ml', price: 2 }
    ]);
    const request = 'מחר אני יוצא ב־6 בבוקר ויש לי שעתיים נסיעה. תרכיב לי סל לארוחת בוקר לדרך שאפשר להכין בערב ולאכול ביד אחת, עם שתייה בלי כוס';
    const eveningPrep = 'להכין את כריך הביצים בערב, לעטוף בנייר ולשמור במקרר עד היציאה.';
    const result = await send(session._id, request, scriptedModel([
      functionCallTurn([{ name: 'addTravelBreakfast', args: {
        requestText: request, dish: 'כריך ביצים לדרך', servings: 1, servingsSource: 'ASSUMED', eveningPrep,
        ingredients: [
          { name: 'bread', coreSearchTerm: 'לחם', quantity: { amount: 100, unit: 'g' } },
          { name: 'eggs', coreSearchTerm: 'ביצים', quantity: { amount: 2, unit: 'units' } }
        ],
        drink: { name: 'מיץ תפוחים', coreSearchTerm: 'מיץ תפוחים', quantity: { amount: 1, unit: 'carton' } }
      } }]),
      functionCallTurn([{ name: 'optimizeBasket', args: {} }]),
      textTurn(eveningPrep)
    ]), { matcher: createFakeMatcher({ codes: { ...MATCHING_CODES, 'מיץ תפוחים': new Set([carton, generic]) } }) });
    assert.equal(result.cart.recipePlans[0]?.notes, eveningPrep);
    assert.deepEqual(result.cart.items[2]?.quantity, { amount: 1, unit: 'carton' });
    assert.equal(selectBasket(result.cart).basket?.items[2]?.products[0]?.productCode, carton);
  });

  test('a travel drink whose container no catalog product documents is rejected before the plan is saved', async () => {
    const { session } = await createSession(testDb.db);
    const carton = '7299000000996';
    await addMealOffers([{ code: carton, name: 'מיץ תפוחים קרטון 200 מ״ל', amount: 200, unit: 'ml', price: 3 }]);
    const request = 'תרכיב לי סל לארוחת בוקר לדרך';
    const plan = (drink: Record<string, unknown>) => ({ name: 'addTravelBreakfast', args: {
      requestText: request, dish: 'כריך לדרך', servings: 1, servingsSource: 'ASSUMED', eveningPrep: 'להכין בערב ולעטוף.',
      ingredients: [{ name: 'bread', coreSearchTerm: 'לחם', quantity: { amount: 100, unit: 'g' } }], drink
    } });
    const result = await send(session._id, request, scriptedModel([
      functionCallTurn([plan({ name: 'מיץ תפוחים', coreSearchTerm: 'מיץ תפוחים', quantity: { amount: 1, unit: 'bottle' } })]),
      functionCallTurn([plan({ name: 'מיץ תפוחים', coreSearchTerm: 'מיץ תפוחים', quantity: { amount: 1, unit: 'carton' } })]),
      textTurn('done')
    ]));
    const travel = result.events.filter(event => event.type === 'tool.completed' && event.tool === 'addTravelBreakfast');
    assert.deepEqual(travel.map(event => event.type === 'tool.completed' && event.status), ['error', 'ok']);
    assert.deepEqual(result.cart.items.at(-1)?.quantity, { amount: 1, unit: 'carton' });
    assert.equal(result.cart.recipePlans.length, 1);
  });

  test('a produce waste preview verifies each basket total and leftover grams without editing the cart', async () => {
    const { session } = await createSession(testDb.db);
    const small = '7299000000118';
    const large = '7299000000125';
    const carrot = '7299000000132';
    await addMealOffers([
      { code: small, name: 'חסה 150 גרם', amount: 150, unit: 'g', price: 7 },
      { code: large, name: 'חסה 300 גרם', amount: 300, unit: 'g', price: 5 },
      { code: carrot, name: 'גזר 500 גרם', amount: 500, unit: 'g', price: 6 }
    ]);
    const cart = await getOrCreateCart(testDb.db, session._id);
    const existing = await saveCart(testDb.db, session._id, cart.revision, { ...mutableFields(cart), items: [referenceItems()[0]!], itemsVersion: 1 });
    const text = 'כל שבוע אני זורק חצי שקית חסה';
    const lettuce = (amount: number) => ({ name: 'חסה', coreSearchTerm: 'חסה', quantity: { amount, unit: 'g' } });
    const model = scriptedModel([
      functionCallTurn([{ name: 'compareProduceWaste', args: {
        requestText: text, servings: 1, servingsSource: 'ASSUMED', produce: 'חסה',
        firstMeal: { dish: 'סלט חסה', ingredients: [lettuce(120)] },
        secondMeal: { dish: 'חסה וגזר צלויים', ingredients: [lettuce(130), { name: 'גזר', coreSearchTerm: 'גזר', quantity: { amount: 100, unit: 'g' } }] }
      } }])
    ]);
    const result = await send(session._id, text, model, { matcher: createFakeMatcher({ codes: { חסה: new Set([small, large]), גזר: new Set([carrot]) } }) });
    assert.equal(result.cart.revision, existing.revision);
    assert.deepEqual(result.cart.items, existing.items);
    assert.match(result.result.message.content, /7\.00[\s\S]*150 גרם[\s\S]*להישאר 30 גרם/u);
    assert.match(result.result.message.content, /11\.00[\s\S]*300 גרם[\s\S]*להישאר 50 גרם/u);
  });

  test('a group link combines guest choices into one priced cart without duplicate imports', async () => {
    const { session } = await createSession(testDb.db);
    const dough = '7299000000149';
    const olives = '7299000000156';
    const mushrooms = '7299000000163';
    await addMealOffers([
      { code: dough, name: 'בצק פיצה 3 יחידות', amount: 3, unit: 'units', price: 17 },
      { code: olives, name: 'זיתים 150 גרם', amount: 150, unit: 'g', price: 9 },
      { code: mushrooms, name: 'פטריות 200 גרם', amount: 200, unit: 'g', price: 8 }
    ]);
    const requestText = 'בואו נעשה ערב פיצה. שכל אחד יבחר תוספת';
    const plan = {
      requestText, title: 'ערב פיצה',
      base: [{ name: 'בצק פיצה', coreSearchTerm: 'בצק פיצה', quantity: { amount: 1, unit: 'units' } }],
      toppings: [
        { name: 'זיתים', coreSearchTerm: 'זיתים', quantity: { amount: 40, unit: 'g' } },
        { name: 'פטריות', coreSearchTerm: 'פטריות', quantity: { amount: 40, unit: 'g' } }
      ]
    };
    const created = await send(session._id, requestText, scriptedModel([functionCallTurn([{ name: 'createToppingPoll', args: plan }])]));
    const attachment = created.result.message.attachment;
    assert.equal(attachment?.type, 'toppingPoll');
    assert.equal(created.cart.items.length, 0);
    assert.deepEqual(created.events.find(event => event.type === 'agent.completed')?.message.attachment, attachment);
    const token = attachment.token;
    const guestIds = [randomUUID(), randomUUID(), randomUUID()];
    await Promise.all(guestIds.map((id, index) => voteForTopping(testDb.db, token, id, index === 0 ? '1' : '2')));
    const changed = await voteForTopping(testDb.db, token, guestIds[1]!, '1');
    assert.deepEqual(toppingPollView(changed, undefined, guestIds[1]).toppings.map(topping => topping.votes), [2, 1]);
    const pollMatcher = createFakeMatcher({ codes: {
      'בצק פיצה': new Set([dough]), זיתים: new Set([olives]), פטריות: new Set([mushrooms])
    } });
    const pipeline = new CartPipeline({ db: testDb.db, matcher: { callModel: pollMatcher.callModel, model: 'fake-poll-matcher' } });
    const owner = session.checkoutOwnerId ?? session._id;
    await assert.rejects(importToppingPoll(testDb.db, token, session._id, 'different-owner', pipeline), /Group link unavailable/u);
    const cart = await importToppingPoll(testDb.db, token, session._id, owner, pipeline);
    assert.equal(cart.recipePlans[0]?.servings, 3);
    assert.deepEqual(cart.items.map(item => item.quantity), [{ amount: 3, unit: 'units' }, { amount: 80, unit: 'g' }, { amount: 40, unit: 'g' }]);
    assert.deepEqual(selectBasket(cart).basket?.items.map(line => line.packageCount), [1, 1, 1]);
    assert.equal(selectBasket(cart).basket?.totalPriceIls, 34);
    assert.equal((await importToppingPoll(testDb.db, token, session._id, owner, pipeline)).revision, cart.revision);
    assert.ok((await getToppingPoll(testDb.db, token)).closedAt);
    await assert.rejects(voteForTopping(testDb.db, token, guestIds[0]!, '2'), /Voting has closed/u);
  });

  test('a request to move the basket to the store is answered with the transfer button', async () => {
    const key = process.env.SMARTCART_WIZSTORE_CART_LINK_KEY;
    process.env.SMARTCART_WIZSTORE_CART_LINK_KEY = 'fixture-key';
    try {
      const { session } = await createSession(testDb.db);
      const offer = (args = {}) => functionCallTurn([{ name: 'offerBasketTransfer', args }]);
      const refused = (pattern: RegExp, next: ReturnType<typeof functionCallTurn>) => (request: Parameters<typeof lastToolResponses>[0]) => {
        assert.match(String(lastToolResponses(request)[0]?.response.error), pattern);
        return next;
      };
      const ask = 'אני רוצה להעביר אותה לרמי לוי עכשיו';
      const empty = await send(session._id, ask, scriptedModel([offer(), refused(/cart is empty/u, textTurn('הסל עדיין ריק.'))]));
      assert.equal(empty.result.message.attachment, undefined);

      const cart = await getOrCreateCart(testDb.db, session._id);
      await saveCart(testDb.db, session._id, cart.revision, {
        ...mutableFields(cart), items: [referenceItems()[0]!], selectedStoreKey: STORES.shufersal, itemsVersion: 1
      });
      // Prices first, then the store the customer named, then the button for exactly that store.
      const moved = await send(session._id, ask, scriptedModel([
        offer({ storeKey: STORES.ramiLevy }),
        refused(/Call optimizeBasket/u, functionCallTurn([{ name: 'optimizeBasket', args: {} }])),
        offer({ storeKey: STORES.ramiLevy }),
        refused(/Call selectStore/u, functionCallTurn([{ name: 'selectStore', args: { storeKey: STORES.ramiLevy, userQuote: 'להעביר אותה לרמי לוי' } }])),
        offer({ storeKey: STORES.ramiLevy })
      ]), { via: 'voice' });
      assert.deepEqual(moved.result.message.attachment, { type: 'basketTransfer' });
      assert.match(moved.result.message.content, /הסל מוכן להעברה: \*\*רמי לוי/u);
      assert.match(moved.result.message.content, /לחצו על הכפתור/u);
      assert.equal(toCartView(moved.cart).basket?.storeKey, STORES.ramiLevy);
    } finally {
      if (key === undefined) delete process.env.SMARTCART_WIZSTORE_CART_LINK_KEY;
      else process.env.SMARTCART_WIZSTORE_CART_LINK_KEY = key;
    }
  });

  test('catalog photos remain numbered when a voice follow-up refines a remembered snack', async () => {
    const { session } = await createSession(testDb.db);
    const names = ['ופלון שוקולד מריר', 'ופלון במילוי שוקולד', 'ופלון שוקולד חלב', 'ופלון במילוי וניל'];
    const codes = ['7299000000200', '7299000000217', '7299000000224', '7299000000231'];
    const offers = names.map((name, index) => ({ code: codes[index]!, name, amount: 30, unit: 'g', price: 5 }));
    await addMealOffers(offers);
    await collections.supplierProducts(testDb.db).insertMany(offers.map(({ code, name }) => ({
      _id: `offer-v2:shufersal:web:${code}`, retailer: 'shufersal', productCode: code, name, url: null, online: true,
      imageUrl: `https://res.cloudinary.com/shufersal/image/upload/v1/${code}.jpg`, fetchedAt: new Date(), expiresAt: new Date(Date.now() + 60_000)
    })));
    const requestText = 'תמצא לי את החטיף שהייתי אוכל בבית ספר. עטיפה כחולה, עגול, עם שוקולד בפנים.';
    const question = 'האם המרקם שלו היה פריך כמו ופל?';
    const first = await send(session._id, requestText, scriptedModel([functionCallTurn([{ name: 'findRememberedProduct', args: {
      requestText, searchTerms: ['ופלון שוקולד', 'ופלון'], question
    } }])]));
    const initial = first.result.message.attachment;
    assert.equal(initial?.type, 'productPhotos');
    assert.equal(initial.candidates.length, 3);
    assert.deepEqual(initial.candidates.map(candidate => candidate.name), names.slice(0, 3));
    assert.ok(first.result.message.content.endsWith(question));
    assert.equal(first.cart.items.length, 0);
    const spoken = 'השני נראה דומה, אבל זה היה במילוי וניל';
    const second = await send(session._id, spoken, scriptedModel([model => {
      assert.ok(model.systemInstruction.includes('Active product identification'));
      assert.ok(model.systemInstruction.includes(initial.candidates[1]!.productId));
      return functionCallTurn([{ name: 'findRememberedProduct', args: {
        requestText: spoken, searchTerms: ['ופלון'], refinementTerms: ['ופלון וניל'], reference: 2, question: 'זוכרים אם הציפוי מבחוץ היה שוקולד?'
      } }]);
    }]), { via: 'voice' });
    const updated = second.result.message.attachment;
    assert.equal(updated?.type, 'productPhotos');
    assert.equal(updated.candidates[0]?.name, names[3]);
    const savedSession = await collections.sessions(testDb.db).findOne({ _id: session._id });
    assert.ok(savedSession?.messages.some(message => message.via === 'voice' && message.content === spoken));
    assert.equal(savedSession?.pendingClarification?.productIdentification?.clues.at(-1), spoken);
    assert.equal(second.cart.revision, first.cart.revision);
  });

  test('a milk replacement keeps the volume of the existing cartons and keeps the requirement', async () => {
    const { session } = await createSession(testDb.db);
    const oversized = '7299000000033';
    await collections.products(testDb.db).insertOne(toProductDocument({
      ...record(`${STORES.shufersal}:7290000042015`), _id: `${STORES.shufersal}:${oversized}`, productCode: oversized,
      name: 'חלב טרי 3% 1.5 ליטר', package: { quantity: 1.5, unit: 'l', isWeighted: false }, pricing: { listedPriceIls: 8.5 }
    }, { sourceFile: 'test-milk-volume', sourceSha256: 'synthetic', now: new Date() }));
    const cart = await getOrCreateCart(testDb.db, session._id);
    const item = { ...referenceItems()[0]!, quantity: { amount: 2, unit: 'pack' as const } };
    await saveCart(testDb.db, session._id, cart.revision, {
      ...mutableFields(cart), items: [item], selectedStoreKey: STORES.shufersal, mode: 'preferences-first', itemsVersion: 1
    });
    const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
    const priced = await send(session._id, 'Price my milk', scriptedModel([optimize, textTurn('I priced the milk.')]));
    await assert.rejects(substituteChoice(testDb.db, priced.cart, item.id, `${STORES.shufersal}:7290000042435`, true), /keep these requirements/u);
    const message = 'Replace the milk with a suitable product in the same amount';
    const replace = (code: string) => functionCallTurn([{ name: 'replaceProduct', args: {
      itemId: item.id, productId: `${STORES.shufersal}:${code}`, userQuote: message
    } }]);
    const swapped = await send(session._id, message, scriptedModel([
      replace(oversized), request => {
        assert.match(String(lastToolResponses(request)[0]?.response.error), /same total volume/u);
        return replace('7290000042015');
      }, optimize, textTurn('I replaced the milk and kept the same volume.')
    ]));
    assert.equal(swapped.cart.items.length, 1);
    assert.equal(swapped.cart.items[0]?.id, item.id);
    assert.equal(swapped.cart.items[0]?.catalogProductCode, '7290000042015');
    assert.deepEqual(swapped.cart.items[0]?.quantity, { amount: 2000, unit: 'ml' });
    assert.deepEqual(swapped.cart.items[0]?.requirements, ['3%']);
    assert.equal(selectBasket(swapped.cart).basket?.items[0]?.products[0]?.packageCount, 2);
  });

  test('the attached photo produces visible evidence and assumptions before building the selected recipe', async () => {
    const { session } = await createSession(testDb.db);
    const photo: MealPhoto = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=' };
    const caption = 'Suggest a home version of the dish in the photo and build a shopping cart.';
    const choice = 'Baked omelette';
    const estimate = 'I would use an oven; the cooking method is unclear.';
    const inspection = await send(session._id, caption, scriptedModel([request => {
      assert.deepEqual(request.tools.map(tool => tool.name), ['offerPhotoMeal']);
      assert.deepEqual(request.contents.at(-1)?.parts?.at(-1)?.inlineData, photo);
      return functionCallTurn([{ name: 'offerPhotoMeal', args: { requestText: caption, dish: 'Possibly an omelette', visible: ['A folded, golden dish'],
        assumptions: [estimate], options: [{ title: choice, description: 'Eggs cooked in the oven' }, { title: 'Skillet omelette', description: 'Eggs cooked in a pan' }]
      } }]);
    }]), { photo });
    assert.equal(inspection.result.status, 'clarification');
    assert.match(inspection.result.message.content, /Visible in the photo/u);
    assert.match(inspection.result.message.content, /cooking method is unclear/u);
    assert.equal(inspection.cart.items.length, 0);
    const stored = await collections.sessions(testDb.db).findOne({ _id: session._id });
    assert.equal(stored?.messages[0]?.hasPhoto, true);
    assert.equal(JSON.stringify(stored).includes(photo.data), false);
    const cooked = await send(session._id, choice, scriptedModel([request => {
      assert.match(request.systemInstruction, /cooking method is unclear/u);
      return functionCallTurn([{ name: 'addRecipe', args: { requestText: caption, recipe: { dish: choice, servings: 2, servingsSource: 'ASSUMED',
        ingredients: [{ name: 'eggs', coreSearchTerm: 'ביצים', quantity: { amount: 4, unit: 'units' } }]
      } } }]);
    }, functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('The ingredients for the baked omelette are in the cart.')]));
    assert.deepEqual(cooked.cart.items.map(item => item.product), ['eggs']);
  });

  test('builds, verifies and saves a multi-item cart, then follows up conversationally (27)', async () => {
    const { session } = await createSession(testDb.db);

    // 1. Extract items; a wrong amount is rejected. Gemini also drops "3%", which the wording states, so it is kept.
    const build = scriptedModel([
      functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'add_items', requestText: REQUEST_TEXT, items: [{ ...MILK, quantity: { amount: 5, unit: 'l' } }, ...ITEMS.slice(1)] }] } }]),
      functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'add_items', requestText: REQUEST_TEXT, items: [{ ...MILK, constraintEvidence: [MILK.constraintEvidence[1]] }, ...ITEMS.slice(1)] }] } }]),
      request => {
        assert.equal(lastToolResponses(request)[0]!.response.ok, true);
        return functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
      },
      request => {
        const result = lastToolResponses(request)[0]!.response.result as { recommended: { store: string; totalIls: number } };
        return textTurn(`${result.recommended.store}: ₪${result.recommended.totalIls}`);
      }
    ]);
    const first = await send(session._id, REQUEST, build);
    assert.equal(first.result.status, 'completed');
    assert.equal(first.result.message.content, 'Rami Levy: ₪67.26');
    assert.equal(first.cart.items.length, 4);
    assert.deepEqual(first.cart.items[0]!.requirements, ['3%']);
    assert.deepEqual(first.cart.items[0]!.preferences, ['Tnuva']);
    assert.equal(first.cart.calculation?.status, 'COMPLETE');
    assert.equal(first.cart.calculation?.verification.passed, true);
    assert.equal(first.cart.calculation?.itemsVersion, first.cart.itemsVersion);
    const basket = selectBasket(first.cart).basket!;
    assert.equal(basket.storeKey, STORES.ramiLevy);
    assert.equal(basket.totalPriceIls, 67.26);
    assert.ok(first.events.some(event => event.type === 'tool.progress'), 'real matching progress is streamed');
    assert.deepEqual(first.events.filter(event => event.type === 'tool.started').map(event => event.type === 'tool.started' && event.tool), ['updateCart', 'updateCart', 'optimizeBasket']);
    assert.ok(first.events.some(event => event.type === 'cart.updated' && event.cart.status === 'COMPLETE'));
    assert.equal(first.events.at(-1)?.type, 'agent.completed');
    const matcherCallsAfterBuild = matcher.stats.calls;
    assert.ok(matcherCallsAfterBuild > 0);

    // 2. "Make it cheaper": the mode changes, every requirement stays, matching is fully cached.
    const cheaper = scriptedModel([
      functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'set_mode', mode: 'cheapest', userQuote: 'Make it cheaper' }] } }]),
      functionCallTurn([{ name: 'optimizeBasket', args: {} }]),
      request => textTurn(`Cheapest: ₪${(lastToolResponses(request)[0]!.response.result as { recommended: { totalIls: number } }).recommended.totalIls}`)
    ]);
    const second = await send(session._id, 'Make it cheaper', cheaper);
    assert.equal(second.cart.mode, 'cheapest');
    assert.deepEqual(second.cart.items[0]!.requirements, ['3%']);
    const cheapest = selectBasket(second.cart).basket!;
    assert.ok(cheapest.totalPriceIls <= basket.totalPriceIls);
    assert.equal(cheapest.totalPriceIls, Math.min(...second.cart.calculation!.result.storeComparisons.map(store => store.cheapest.totalPriceIls)));
    assert.equal(matcher.stats.calls, matcherCallsAfterBuild, 'unchanged items reuse cached decisions');

    // 3. "Only Tnuva milk": Tnuva becomes mandatory and 3% is kept.
    const onlyTnuva = scriptedModel([
      request => {
        const milk = cartFromInstruction(request).items.find(item => item.product === 'milk')!;
        return functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'set_constraints', itemId: milk.itemId, userQuote: 'Only Tnuva milk', constraints: [{ value: '3%', type: 'REQUIREMENT' }, { value: 'Tnuva', type: 'REQUIREMENT', kind: 'BRAND' }] }] } }]);
      },
      functionCallTurn([{ name: 'optimizeBasket', args: {} }]),
      textTurn('Switched to Tnuva milk only.')
    ]);
    const third = await send(session._id, 'Only Tnuva milk', onlyTnuva);
    const milkItem = third.cart.items.find(item => item.product === 'milk')!;
    assert.deepEqual(milkItem.requirements, ['3%', 'Tnuva']);
    assert.deepEqual(milkItem.preferences, []);
    const milkLine = selectBasket(third.cart).basket!.items.find(line => line.item === 'milk')!;
    for (const product of milkLine.products) {
      assert.deepEqual(product.requirementChecks.map(check => [check.requirement, check.result]), [['3%', 'MET'], ['Tnuva', 'MET']]);
    }

    // 4. "Remove eggs" without recalculating: the backend recalculates and verifies before answering.
    const removeEggs = scriptedModel([
      request => {
        const eggs = cartFromInstruction(request).items.find(item => item.product === 'eggs')!;
        return functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'remove_items', itemIds: [eggs.itemId], userQuote: 'Remove eggs' }] } }]);
      },
      textTurn('Removed the eggs.'),
      request => {
        assert.match(String(request.contents.at(-1)?.parts?.[0]?.text), /SYSTEM NOTE/u);
        return textTurn('Removed the eggs. Your verified cart now has 3 items.');
      }
    ]);
    const fourth = await send(session._id, 'Remove eggs', removeEggs);
    assert.equal(fourth.cart.items.length, 3);
    assert.ok(!fourth.cart.items.some(item => item.product === 'eggs'));
    assert.equal(fourth.cart.calculation?.itemsVersion, fourth.cart.itemsVersion, 'the saved calculation is current');
    assert.equal(selectBasket(fourth.cart).basket?.items.length, 3);
    assert.ok(fourth.events.some(event => event.type === 'tool.started' && event.label === 'Verifying your final cart'));
    assert.equal(fourth.result.message.content, 'Removed the eggs. Your verified cart now has 3 items.');

    // 26. The conversation and run metadata are persisted.
    const stored = await collections.sessions(testDb.db).findOne({ _id: session._id });
    assert.deepEqual(stored?.messages.map(entry => entry.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    assert.equal(stored?.activeRun, null, 'the run lock is released');
    const runs = await collections.agentRuns(testDb.db).find({ sessionId: session._id }).sort({ startedAt: 1 }).toArray();
    assert.equal(runs.length, 4);
    assert.ok(runs.every(run => run.status === 'completed' && run.durationMs !== null && run.tokenUsage.totalTokens > 0));
    assert.ok(runs[0]!.toolCalls.some(call => call.name === 'updateCart' && call.status === 'error'), 'the rejected extraction is recorded');
  });

  test('30. a recipe request becomes a validated ingredient plan and a priced cart', async () => {
    const recipeMatcher = createFakeMatcher({
      identity: (product, candidate) => ({
        'wheat flour': /^קמח (?:לבן|ארוז)/u,
        'dry yeast': /^שמרי/u,
        'tomato sauce': /^רוטב עגבניות/u,
        mozzarella: /מוצרלה/u
      } as Record<string, RegExp>)[product]?.test(candidate.name) === true &&
        (product !== 'mozzarella' || MATCHING_CODES.mozzarella!.has(candidate.id.split(':').at(-1)!))
    });
    const { session } = await createSession(testDb.db);
    const model = scriptedModel([
      functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'add_recipe', requestText: 'make pizza for 4 people', recipe: {
        dish: 'pizza', servings: 4, servingsSource: 'EXPLICIT',
        ingredients: [
          { name: 'wheat flour', coreSearchTerm: 'קמח', quantity: { amount: 500, unit: 'g' } },
          { name: 'dry yeast', coreSearchTerm: 'שמרים', quantity: { amount: 0, unit: 'unspecified' } },
          { name: 'tomato sauce', coreSearchTerm: 'רוטב עגבניות', quantity: { amount: 220, unit: 'g' } },
          { name: 'mozzarella', coreSearchTerm: 'מוצרלה', quantity: { amount: 400, unit: 'g' } },
          { name: 'fresh basil', coreSearchTerm: 'בזיליקום', quantity: { amount: 0, unit: 'unspecified' }, optional: true }
        ]
      } }] } }]),
      functionCallTurn([{ name: 'optimizeBasket', args: {} }]),
      textTurn('Here is your pizza shopping list.')
    ]);
    const events: AgentEvent[] = [];
    await runShoppingAgent({
      db: testDb.db, sessionId: session._id, message: 'I want to make pizza for 4 people', model,
      matcher: { callModel: recipeMatcher.callModel, model: 'fake-recipe-matcher' }, emit: event => events.push(event), signal: new AbortController().signal
    });
    const cart = (await getCart(testDb.db, session._id))!;
    assert.equal(cart.recipePlans.length, 1);
    assert.equal(cart.recipePlans[0]!.servings, 4);
    assert.equal(cart.items.length, 4, 'the optional basil is listed but not added');
    assert.ok(cart.items.every(item => item.origin.type === 'RECIPE'));
    assert.equal(cart.calculation?.status, 'COMPLETE');
    assert.equal(cart.calculation?.verification.passed, true);
    const view = toCartView(cart);
    assert.equal(view.recipePlans[0]!.ingredients.find(ingredient => ingredient.name === 'fresh basil')?.optional, true);
    assert.equal(view.basket?.lines.length, 4);
  });

  test('asks a clarifying question, stores it, and treats the next message as the answer', async () => {
    const { session } = await createSession(testDb.db);
    const ask = scriptedModel([functionCallTurn([{ name: 'requestClarification', args: { question: 'Should the cake be chocolate or vanilla?', options: ['Chocolate', 'Vanilla'] } }])]);
    const { result, events } = await send(session._id, 'I want to bake a cake', ask);
    assert.equal(result.message.kind, 'clarification');
    assert.deepEqual(result.message.options, ['Chocolate', 'Vanilla']);
    assert.ok(events.some(event => event.type === 'clarification.required'));
    assert.equal((await collections.sessions(testDb.db).findOne({ _id: session._id }))?.pendingClarification?.question, 'Should the cake be chocolate or vanilla?');

    const answer = scriptedModel([request => {
      assert.match(request.systemInstruction, /Should the cake be chocolate or vanilla\?/u);
      assert.equal(request.contents.at(-1)?.parts?.[0]?.text, 'Chocolate');
      return textTurn('Great, chocolate it is.');
    }]);
    await send(session._id, 'Chocolate', answer);
    assert.equal((await collections.sessions(testDb.db).findOne({ _id: session._id }))?.pendingClarification, null);
  });

  test('a vague request ("something tasty with chocolate") adds the clear item, asks with options and checks only the clear item', async () => {
    const { session } = await createSession(testDb.db);
    const message = 'I want 2 bottles of milk and something tasty with chocolate';
    const milk = { sourceText: '2 bottles of milk', product: 'milk', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'bottle' } };
    const vague = { sourceText: 'something tasty with chocolate', product: 'chocolate', coreSearchTerm: 'שוקולד', quantity: { amount: 0, unit: 'unspecified' } };
    const options = ['Chocolate bar', 'Chocolate spread', 'Chocolate cookies', 'Chocolate milk'];
    const checked = new Set<string>();
    const recording: typeof matcher = { ...matcher, callModel: args => {
      checked.add(JSON.parse(/^Product wanted: (.*)$/mu.exec(args.prompt)?.[1] ?? 'null'));
      return matcher.callModel(args);
    } };
    const model = scriptedModel([
      functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'add_items', requestText: '2 bottles of milk and something tasty with chocolate', items: [milk, vague] }] } }]),
      request => {
        assert.match(JSON.stringify(lastToolResponses(request)[0]?.response), /not a specific product/u, 'the vague item is refused');
        return functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'add_items', requestText: '2 bottles of milk', items: [milk] }] } }]);
      },
      functionCallTurn([{ name: 'requestClarification', args: { question: 'What kind of chocolate treat would you like?', options } }])
    ]);
    const { result, events, cart } = await send(session._id, message, model, { matcher: recording });
    assert.equal(result.message.kind, 'clarification');
    assert.deepEqual(result.message.options, options);
    assert.deepEqual(cart.items.map(item => item.product), ['milk']);
    assert.equal(cart.calculation, null, 'nothing is priced before the answer');
    assert.deepEqual([...checked], ['milk'], 'the milk is checked early; the unanswered chocolate never is');
    assert.ok(!events.some(event => event.type === 'tool.started' && event.tool === 'optimizeBasket'), 'no basket search ran');
  });

  test('an affirmative reply resumes the Hebrew shopping request with its original amounts and requirements', async () => {
    const { session } = await createSession(testDb.db);
    const pizza = 'פיצה ל 10 אנשים';
    const candy = 'ממתקים בלי סוכר לסבתא שיספיק לה לחודש וחצי';
    const message = `אני רוצה להכין עוגה חמה , בנוסף רוצה במבה לבן , ורוצה ${pizza} , ורוצה גם להכין שניצל לילדים עם צ'יבס  , ו${candy}`;
    const question = 'האם לבחור עבורך את המצרכים והכמויות?';
    const bamba = { sourceText: 'במבה לבן', product: 'במבה לבן', coreSearchTerm: 'במבה לבן', quantity: { amount: 1, unit: 'unspecified' } };
    await send(session._id, message, scriptedModel([functionCallTurn([{ name: 'requestClarification', args: { question } }])]));

    const recipe = {
      dish: 'פיצה', servings: 10, servingsSource: 'EXPLICIT',
      ingredients: [{ name: 'קמח', coreSearchTerm: 'קמח', quantity: { amount: 1500, unit: 'g' } }]
    };
    const reply = scriptedModel([
      functionCallTurn([{ name: 'addRecipe', args: { requestText: question, recipe } }]),
      request => {
        assert.equal(lastToolResponses(request)[0]?.response.ok, false, 'assistant wording cannot authorize an addition');
        return functionCallTurn([
          { name: 'addItems', args: { requestText: bamba.sourceText, items: [bamba] } },
          { name: 'addRecipe', args: { requestText: 'להכין עוגה חמה', recipe: {
            ...recipe, dish: 'עוגה חמה', servings: 6, servingsSource: 'ASSUMED'
          } } },
          { name: 'addRecipe', args: { requestText: pizza, recipe } },
          { name: 'addRecipe', args: { requestText: "להכין שניצל לילדים עם צ'יבס", recipe: {
            dish: 'שניצל וצ׳יפס', servings: 4, servingsSource: 'ASSUMED',
            ingredients: [{ name: 'חזה עוף', coreSearchTerm: 'חזה עוף', quantity: { amount: 500, unit: 'g' } }]
          } } },
          { name: 'addRecipe', args: { requestText: candy, recipe: {
            dish: 'ממתקים לסבתא', servings: 1, servingsSource: 'ASSUMED',
            ingredients: [{ name: 'סוכריות', coreSearchTerm: 'סוכריות', requirements: ['ללא סוכר'], quantity: { amount: 3, unit: 'pack' } }]
          } } }
        ]);
      },
      request => {
        assert.deepEqual(lastToolResponses(request).map(tool => tool.response.ok), [true, true, true, true, true]);
        return functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
      },
      textTurn('עדכנתי את העגלה.')
    ]);
    const { cart } = await send(session._id, 'כן', reply);
    assert.equal(cart.items.filter(item => item.product === bamba.product).length, 1);
    assert.deepEqual(cart.items.find(item => item.product === bamba.product)?.quantity, { amount: 0, unit: 'unspecified' });
    assert.equal(cart.recipePlans.length, 4);
    assert.equal(cart.recipePlans.find(plan => plan.dish === 'פיצה')?.servings, 10);
    assert.deepEqual(cart.items.find(item => item.product === 'סוכריות')?.requirements, ['בלי סוכר']);
    assert.equal(cart.calculation?.verification.passed, true);
    assert.equal((await collections.sessions(testDb.db).findOne({ _id: session._id }))?.pendingClarification, null);
  });

  test('a clarification remains answerable after a failed addition and skips groceries already added', async () => {
    const { session } = await createSession(testDb.db);
    const milk = { sourceText: '2 bottles of milk', product: 'milk', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'bottle' } };
    const addMilk = { name: 'addItems', args: { requestText: milk.sourceText, items: [milk] } };
    const question = 'Should I choose the pizza ingredients?';
    const option = 'Choose the ingredients';
    const recipe = {
      dish: 'pizza', servings: 4, servingsSource: 'ASSUMED',
      ingredients: [{ name: 'mozzarella', coreSearchTerm: 'מוצרלה', quantity: { amount: 400, unit: 'g' } }]
    };
    await send(session._id, 'Please add 2 bottles of milk. I want to make pizza.', scriptedModel([
      functionCallTurn([addMilk]),
      functionCallTurn([{ name: 'requestClarification', args: { question, options: [option] } }])
    ]));
    const failed = await send(session._id, option, scriptedModel([
      functionCallTurn([{ name: 'addRecipe', args: { requestText: question, recipe } }]),
      textTurn('Could not add the ingredients.')
    ]));
    assert.deepEqual(failed.cart.items.map(item => item.product), ['milk']);
    assert.equal((await collections.sessions(testDb.db).findOne({ _id: session._id }))?.pendingClarification?.question, question);

    const resumed = await send(session._id, option, scriptedModel([
      functionCallTurn([addMilk, { name: 'addRecipe', args: { requestText: 'make pizza', recipe } }]),
      request => {
        assert.match(String(lastToolResponses(request)[0]?.response.error), /already in the cart/u);
        assert.equal(lastToolResponses(request)[1]?.response.ok, true);
        return functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
      },
      textTurn('Added the pizza ingredients.')
    ]));
    assert.deepEqual(resumed.cart.items.map(item => item.product), ['milk', 'mozzarella']);
    assert.equal((await collections.sessions(testDb.db).findOne({ _id: session._id }))?.pendingClarification, null);
  });

  test('a spoken request is stored as voice and reported back with the text the agent used', async () => {
    const { session } = await createSession(testDb.db);
    const events: AgentEvent[] = [];
    await runShoppingAgent({
      db: testDb.db, sessionId: session._id, message: 'Do you have oat milk?', via: 'voice',
      model: scriptedModel([textTurn('Let me check.')]), matcher: { callModel: matcher.callModel, model: 'fake-matcher' },
      emit: event => events.push(event), signal: new AbortController().signal
    });
    const started = events.find(event => event.type === 'agent.started');
    assert.equal(started?.type === 'agent.started' && started.userText, 'Do you have oat milk?');
    const stored = await collections.sessions(testDb.db).findOne({ _id: session._id });
    assert.equal(stored?.messages[0]?.via, 'voice');
    assert.equal(stored?.messages[1]?.via, undefined, 'the answer is a normal assistant message');
  });

  test('shopping choices wait for approval, remember a selected method across carts and replace it after another choice', async () => {
    const { session } = await createSession(testDb.db);
    const request = 'אני רוצה להכין פיצה ל-4 אנשים';
    const homemade = { title: 'בצק ביתי', description: 'קמח ושמרים להכנת בצק בבית' };
    const ready = { title: 'בצק מוכן', description: 'בצק קנוי עם רוטב ומוצרלה' };
    const offer = (requestText: string, options = [homemade, ready]) => functionCallTurn([{ name: 'offerShoppingChoices', args: {
      requestText, topic: 'pizza', kind: 'recipe', options
    } }]);
    const plan = (requestText: string, servings: number, dish: string, ingredient: string) => functionCallTurn([{ name: 'addRecipe', args: {
      requestText, recipe: { dish, servings, servingsSource: 'EXPLICIT', ingredients: [
        { name: ingredient, coreSearchTerm: ingredient, quantity: { amount: 1, unit: 'pack' } }
      ] }
    } }]);
    const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
    const first = await send(session._id, request, scriptedModel([
      plan(request, 4, 'פיצה מבצק ביתי', 'קמח'),
      response => {
        assert.match(String(lastToolResponses(response)[0]?.response.error), /offerShoppingChoices/u);
        return offer(request);
      }
    ]));
    assert.deepEqual(first.result.message.options, [homemade.title, ready.title]);
    assert.match(first.result.message.content, /קמח ושמרים/u);
    assert.equal(first.cart.items.length, 0);
    assert.deepEqual(await listShoppingMemory(testDb.db, session._id), []);

    const chosen = await send(session._id, homemade.title, scriptedModel([
      response => {
        assert.match(response.systemInstruction, /Current shopping choice[\s\S]+קמח ושמרים/u);
        return plan(request, 4, 'פיצה מבצק ביתי', 'קמח');
      }, optimize, textTurn('הוספתי את המצרכים לבצק ביתי.')
    ]));
    assert.equal(chosen.cart.recipePlans[0]?.servings, 4);
    assert.deepEqual(await listShoppingMemory(testDb.db, session._id), [{ type: 'choice', topic: 'pizza', kind: 'recipe',
      choice: { ...homemade, ingredients: [{ name: 'קמח', searchTerms: ['קמח'] }] } }]);

    const { session: next } = await createSession(testDb.db, session._id);
    const nextRequest = 'אני רוצה פיצה ל-6 אנשים';
    const recurring = await send(next._id, nextRequest, scriptedModel([offer(nextRequest, [])]));
    assert.match(recurring.result.message.content, /בפעם הקודמת[\s\S]+בצק ביתי[\s\S]+קמח ושמרים/u);
    assert.deepEqual(recurring.result.message.options, ['אותה בחירה', 'הציעו אפשרויות אחרות']);
    assert.equal(recurring.cart.items.length, 0);

    const alternatives = await send(next._id, 'משהו אחר', scriptedModel([
      plan(nextRequest, 6, 'פיצה מבצק ביתי', 'קמח'),
      response => {
        assert.match(String(lastToolResponses(response)[0]?.response.error), /asked for alternatives/u);
        return offer(nextRequest, [ready, { title: 'פיצה על פיתה', description: 'פיתה עם רוטב וגבינה' }]);
      }
    ]));
    assert.deepEqual(alternatives.result.message.options, ['בצק מוכן', 'פיצה על פיתה']);
    assert.equal(alternatives.cart.items.length, 0);
    const changed = await send(next._id, ready.title, scriptedModel([plan(nextRequest, 6, 'פיצה מבצק מוכן', 'בצק פיצה'), optimize, textTurn('הוספתי בצק פיצה מוכן.') ]));
    assert.equal(changed.cart.recipePlans[0]?.servings, 6);
    assert.deepEqual(await listShoppingMemory(testDb.db, session._id), [{ type: 'choice', topic: 'pizza', kind: 'recipe',
      choice: { ...ready, ingredients: [{ name: 'בצק פיצה', searchTerms: ['בצק פיצה'] }] } }]);
    const { session: english } = await createSession(testDb.db, session._id);
    const englishRequest = 'I want pizza';
    const englishMenu = await send(english._id, englishRequest, scriptedModel([functionCallTurn([{ name: 'offerShoppingChoices', args: {
      requestText: englishRequest, topic: 'pizza', kind: 'recipe',
      previousChoiceTranslation: { title: 'Ready-made dough', description: 'Store-bought dough with sauce and mozzarella' }
    } }])]));
    assert.match(englishMenu.result.message.content, /Last time you chose \*\*Ready-made dough\*\*/u);
    assert.deepEqual(englishMenu.result.message.options, ['Use my last choice', 'Show me other options']);
    const { session: personal } = await createSession(testDb.db);
    assert.deepEqual(await listShoppingMemory(testDb.db, personal._id), []);
  });

  test('a new product type joins the cart, and a repeated one waits until append, replace, or keep is selected', async () => {
    const { session } = await createSession(testDb.db);
    const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
    const add = (product: string, coreSearchTerm: string, requestText = product) => functionCallTurn([{ name: 'addItems', args: {
      requestText, items: [{ product, sourceText: product, coreSearchTerm, quantity: { amount: 0, unit: 'unspecified' } }]
    } }]);
    await send(session._id, 'לחם', scriptedModel([add('לחם', 'לחם'), optimize, textTurn('הלחם בסל.')]));
    const eggs = await send(session._id, 'אני רוצה ביצים', scriptedModel([add('ביצים', 'ביצים'), optimize, textTurn('הוספתי ביצים לסל.')]));
    assert.notEqual(eggs.result.status, 'clarification', 'a product the cart does not have is added without asking');
    assert.deepEqual(eggs.cart.items.map(item => item.product), ['לחם', 'ביצים']);

    const first = await send(session._id, 'אני רוצה לחם מלא', scriptedModel([add('לחם מלא', 'לחם מלא')]));
    assert.equal(first.result.status, 'clarification', JSON.stringify(first.events.filter(event => event.type === 'tool.completed')));
    assert.deepEqual(first.result.message.options, ['להוסיף לסל הקיים', 'להחליף בסל חדש', 'להשאיר את הסל כפי שהוא']);
    assert.deepEqual(first.cart.items.map(item => item.product), ['לחם', 'ביצים']);
    const keep = await send(session._id, 'להשאיר את הסל כפי שהוא', scriptedModel([]));
    assert.equal(keep.result.message.content, 'השארתי את הסל כפי שהוא.');
    assert.equal(keep.cart.revision, first.cart.revision);

    await send(session._id, 'אני רוצה לחם מלא', scriptedModel([add('לחם מלא', 'לחם מלא')]));
    const appended = await send(session._id, 'להוסיף לסל הקיים', scriptedModel([add('לחם מלא', 'לחם מלא'), optimize, textTurn('הוספתי לחם מלא לסל.')]));
    assert.deepEqual(appended.cart.items.map(item => item.product), ['לחם', 'ביצים', 'לחם מלא']);

    await send(session._id, 'אני רוצה לחם אחיד', scriptedModel([add('לחם אחיד', 'לחם אחיד')]));
    const invalid = await send(session._id, 'להחליף בסל חדש', scriptedModel([add('ביצים', 'ביצים'), textTurn('הבקשה לא הצליחה.')]));
    assert.equal(invalid.cart.revision, appended.cart.revision, 'validation did not clear the previous cart');
    const replaced = await send(session._id, 'להחליף בסל חדש', scriptedModel([add('לחם אחיד', 'לחם אחיד'), optimize, textTurn('התחלתי סל חדש עם לחם אחיד.')]));
    assert.deepEqual(replaced.cart.items.map(item => item.product), ['לחם אחיד']);
  });

  test('a cheaper basket preview shows comparable prices, then applies the approved exact substitutions', async () => {
    const { session } = await createSession(testDb.db);
    const cart = await getOrCreateCart(testDb.db, session._id);
    await saveCart(testDb.db, session._id, cart.revision, {
      ...mutableFields(cart), items: [referenceItems()[0]!], mode: 'preferences-first', itemsVersion: 1
    });
    const compare = functionCallTurn([{ name: 'compareCheaperBasket', args: {} }]);
    const offered = await send(session._id, 'Compare cheaper alternatives and show exactly what changes', scriptedModel([compare]));
    assert.equal(offered.result.status, 'clarification', JSON.stringify(offered.events.filter(event => event.type === 'tool.completed')));
    assert.match(offered.result.message.content, /per L/u);
    assert.match(offered.result.message.content, /14\.40/u);
    assert.match(offered.result.message.content, /12\.82/u);
    assert.match(offered.result.message.content, /1\.58/u);
    assert.equal(offered.cart.mode, 'preferences-first');
    const accepted = await send(session._id, 'Apply these substitutions', scriptedModel([compare]));
    assert.match(accepted.result.message.content, /I applied the cheaper options/u);
    assert.equal(accepted.cart.mode, 'cheapest');
    assert.equal(selectBasket(accepted.cart).basket?.totalPriceIls, 12.82);
    assert.deepEqual(accepted.cart.items[0]?.requirements, ['3%']);
  });

  test('explicit budget authorization selects cheaper verified products and reports the amount saved', async () => {
    const { session } = await createSession(testDb.db);
    const cart = await getOrCreateCart(testDb.db, session._id);
    await saveCart(testDb.db, session._id, cart.revision, {
      ...mutableFields(cart), items: [referenceItems()[0]!], mode: 'preferences-first', itemsVersion: 1
    });
    const quote = 'if the basket exceeds it, replace products with cheaper alternatives';
    const adjusted = await send(session._id, `My budget is ₪13 and ${quote}`, scriptedModel([
      functionCallTurn([{ name: 'setBudget', args: { userQuote: 'My budget is ₪13', budgetIls: 13 } }]),
      functionCallTurn([{ name: 'compareCheaperBasket', args: { conditionalQuote: quote } }])
    ]));
    assert.match(adjusted.result.message.content, /I applied the cheaper options/u);
    assert.equal(adjusted.cart.mode, 'cheapest');
    assert.equal(adjusted.cart.budget?.amountIls, 13);
    assert.equal(selectBasket(adjusted.cart).basket?.totalPriceIls, 12.82);
  });

  test('restore retrieves the prior cart for the same shopper and excludes snacks when requested', async () => {
    const { session } = await createSession(testDb.db);
    const cart = await getOrCreateCart(testDb.db, session._id);
    const items = [...referenceItems(), cartItem({ product: 'במבה', searchTerms: ['במבה'], quantity: { amount: 1, unit: 'pack' } })];
    const earlier = await saveCart(testDb.db, session._id, cart.revision, { ...mutableFields(cart), items, itemsVersion: 1 });
    await archiveCart(testDb.db, session._id, earlier);
    const { session: next } = await createSession(testDb.db, session._id);
    const restore = functionCallTurn([{ name: 'restorePreviousCart', args: { userQuote: 'שחזר את הסל הקודם', excludeSnacksQuote: 'הוצא חטיפים' } }]);
    const message = 'שחזר את הסל הקודם, הוצא חטיפים';
    const restored = await send(next._id, message, scriptedModel([
      restore, functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('שחזרתי את הסל והסרתי במבה.')
    ]));
    assert.deepEqual(restored.cart.items.map(item => item.product), referenceItems().map(item => item.product));
    assert.equal(restored.cart.calculation?.verification.passed, true);
    const { session: other } = await createSession(testDb.db);
    const isolated = await send(other._id, message, scriptedModel([restore, textTurn('אין סל קודם לשחזור.')]));
    assert.deepEqual(isolated.cart.items, []);
  });

  test('a reported missing product gets compatible alternatives only when their stock is confirmed', async () => {
    const { session } = await createSession(testDb.db);
    const cart = await getOrCreateCart(testDb.db, session._id);
    await saveCart(testDb.db, session._id, cart.revision, {
      ...mutableFields(cart), items: [referenceItems()[0]!], mode: 'preferences-first', selectedStoreKey: STORES.shufersal, itemsVersion: 1
    });
    const priced = await send(session._id, 'Price my list', scriptedModel([
      functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('I checked the price.')
    ]));
    const selected = selectBasket(priced.cart).basket!.items[0]!.products[0]!.productId;
    const alternativesWhen = (stock: 'inStock' | 'unknown') => stockAlternatives(testDb.db, priced.cart, async (_db, ids) => Object.fromEntries(ids.map(id => [id, {
      name: null, url: null, imageUrl: null, online: true,
      offer: { stock: id === selected ? 'outOfStock' as const : stock, priceIls: null, checkedAt: new Date().toISOString() }
    }])));
    const offered = await alternativesWhen('inStock');
    assert.equal(offered.needs[0]?.reason, 'outOfStock');
    const choices = offered.needs[0]?.alternatives ?? [];
    assert.ok(choices.length);
    assert.ok(choices.every(choice => choice.storeKey === STORES.shufersal && !choice.current &&
      choice.onlineStock === 'inStock' && choice.unmetRequirements.length === 0));
    const unconfirmed = await alternativesWhen('unknown');
    assert.deepEqual(unconfirmed.needs[0]?.alternatives, []);
  });

  test('recipes use current pantry declarations and ask about remembered products before adding ingredients', async () => {
    const { session } = await createSession(testDb.db);
    const firstRequest = 'יש לי פסטה ורוטב עגבניות, מה אפשר להכין?';
    const recipe = { title: 'פסטה אפויה', description: 'משתמשים בפסטה וברוטב ומוסיפים מוצרלה' };
    const offer = (requestText: string) => functionCallTurn([{ name: 'offerShoppingChoices', args: {
      requestText, topic: 'pasta bake', kind: 'recipe', options: [recipe, { title: 'פסטה במחבת', description: 'פסטה ברוטב על הכיריים' }]
    } }]);
    const plan = (requestText: string, names = ['פסטה', 'רוטב עגבניות', 'מוצרלה']) => functionCallTurn([{ name: 'addRecipe', args: {
      requestText, recipe: { dish: recipe.title, servings: 2, servingsSource: 'ASSUMED',
        ingredients: names.map(name => ({ name, coreSearchTerm: name, quantity: { amount: 1, unit: 'pack' } })) }
    } }]);
    const optimize = functionCallTurn([{ name: 'optimizeBasket', args: {} }]);
    const options = await send(session._id, firstRequest, scriptedModel([
      functionCallTurn([{ name: 'rememberPantryItems', args: {
        userQuote: 'יש לי פסטה ורוטב עגבניות', inStock: true,
        items: [{ name: 'פסטה', coreSearchTerm: 'פסטה' }, { name: 'רוטב עגבניות', coreSearchTerm: 'רוטב עגבניות' }]
      } }]), offer(firstRequest)
    ]));
    assert.deepEqual(options.cart.items, []);
    const withFreshPantry = await send(session._id, recipe.title, scriptedModel([plan(firstRequest), optimize, textTurn('הוספתי רק מוצרלה.')]));
    assert.deepEqual(withFreshPantry.cart.items.map(item => item.product), ['מוצרלה'], JSON.stringify(withFreshPantry.events.filter(event => event.type === 'tool.completed')));
    assert.equal((await listShoppingMemory(testDb.db, session._id)).filter(item => item.type === 'pantry').length, 2);

    const { session: next } = await createSession(testDb.db, session._id);
    const nextRequest = 'אני רוצה להכין פסטה';
    const pantry = await send(next._id, nextRequest, scriptedModel([offer(nextRequest)]));
    assert.deepEqual(pantry.result.message.form?.checklist?.items.toSorted(), ['פסטה', 'רוטב עגבניות'], 'both products are asked about with the last choice');
    assert.equal(pantry.cart.items.length, 0);
    const reply = formAnswer(pantry.result.message.form!, { repeat: 'אותה בחירה' }, new Set(['פסטה']));
    const withCheckedPantry = await send(next._id, reply, scriptedModel([plan(nextRequest), optimize, textTurn('הוספתי רוטב עגבניות ומוצרלה.')]));
    assert.deepEqual(withCheckedPantry.cart.items.map(item => item.product), ['רוטב עגבניות', 'מוצרלה']);
  });

  test('a remembered product choice preserves the exact catalog product and the requested sugar claim', async () => {
    const { session } = await createSession(testDb.db);
    const request = 'ממתקים לסבתא בלי תוספת סוכר';
    const candy = { title: 'סוכריות מיה בטעם ריבת חלב', description: 'סוכריות ללא תוספת סוכר', productId: `${STORES.ramiLevy}:7290012454202` };
    const choose = functionCallTurn([{ name: 'offerShoppingChoices', args: { requestText: request, topic: 'no-added-sugar sweets', kind: 'product',
      options: [candy, { title: 'חטיף שוקולד', description: 'חיפוש חטיף שוקולד בלי תוספת סוכר' }]
    } }]);
    const plan = (requirements: string[]) => functionCallTurn([{ name: 'addRecipe', args: { requestText: request,
      recipe: { dish: 'ממתקים לסבתא', servings: 1, servingsSource: 'ASSUMED', ingredients: [
        { name: candy.title, coreSearchTerm: 'סוכריות', quantity: { amount: 1, unit: 'pack' }, requirements }
      ] }
    } }]);
    const offered = await send(session._id, request, scriptedModel([plan(['בלי תוספת סוכר']), response => {
      assert.match(String(lastToolResponses(response)[0]?.response.error), /different types first/u);
      return choose;
    }]));
    assert.equal(offered.cart.items.length, 0);
    assert.deepEqual(offered.result.message.options, [candy.title, 'חטיף שוקולד']);
    const approved = await send(session._id, 'הראשונה', scriptedModel([
      plan([]), response => {
        assert.match(String(lastToolResponses(response)[0]?.response.error), /בלי תוספת סוכר/u);
        return plan(['בלי תוספת סוכר']);
      }, functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('בחרת סוכריות מיה בלי תוספת סוכר.')
    ]));
    assert.equal(approved.cart.items[0]?.catalogProductCode, '7290012454202');
    assert.deepEqual(approved.cart.items[0]?.requirements, ['בלי תוספת סוכר']);
    assert.equal(approved.cart.calculation?.verification.passed, true);
    const { session: next } = await createSession(testDb.db, session._id);
    const repeat = await send(next._id, request, scriptedModel([choose]));
    assert.match(repeat.result.message.content, /סוכריות מיה בטעם ריבת חלב/u);
    assert.equal(repeat.cart.items.length, 0);
    const same = await send(next._id, 'אותה בחירה', scriptedModel([plan(['בלי תוספת סוכר']), functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('הוספתי את אותן הסוכריות.') ]));
    assert.equal(same.cart.items[0]?.catalogProductCode, '7290012454202');
  });

  test('an exclusive brand is remembered by product type and can be changed to a preference', async () => {
    const { session } = await createSession(testDb.db);
    const declare = (type: 'REQUIREMENT' | 'PREFERENCE') => functionCallTurn([{ name: 'rememberBrandPreference', args: {
      productQuote: 'שוקולד', coreSearchTerm: 'שוקולד', brand: 'עלית', type
    } }]);
    const request = 'אני רוצה שוקולד';
    const shop = scriptedModel([
      functionCallTurn([{ name: 'addItems', args: { requestText: 'שוקולד', items: [{
        sourceText: 'שוקולד', product: 'שוקולד', coreSearchTerm: 'שוקולד', quantity: { amount: 0, unit: 'unspecified' }
      }] } }]), functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('עדכנתי את הסל.')
    ]);
    const stated = await send(session._id, 'אני קונה שוקולד רק של עלית', scriptedModel([declare('REQUIREMENT'), textTurn('אשמור את עלית כדרישה לשוקולד.') ]));
    assert.equal(stated.cart.items.length, 0);
    const { session: next } = await createSession(testDb.db, session._id);
    const hard = await send(next._id, request, shop);
    assert.deepEqual(hard.cart.items[0]?.requirements, ['עלית']);
    assert.deepEqual(hard.cart.items[0]?.preferences, []);
    await send(next._id, 'לשוקולד אני מעדיף עלית', scriptedModel([declare('PREFERENCE'), textTurn('שמרתי את עלית כהעדפה לשוקולד.') ]));
    const { session: later } = await createSession(testDb.db, session._id);
    const soft = await send(later._id, request, scriptedModel([
      functionCallTurn([{ name: 'addItems', args: { requestText: 'שוקולד', items: [{
        sourceText: 'שוקולד', product: 'שוקולד', coreSearchTerm: 'שוקולד', quantity: { amount: 0, unit: 'unspecified' }
      }] } }]), functionCallTurn([{ name: 'optimizeBasket', args: {} }]), textTurn('עדכנתי את הסל.')
    ]));
    assert.deepEqual(soft.cart.items[0]?.requirements, []);
    assert.deepEqual(soft.cart.items[0]?.preferences, ['עלית']);
  });

  test('replies in the language of the customer\'s words, or of their earlier messages when a message has none', async () => {
    const { session } = await createSession(testDb.db);
    const hebrew = scriptedModel([textTurn('בודק')]);
    await send(session._id, 'יש לכם חלב שיבולת שועל?', hebrew);
    assert.match(hebrew.requests[0]!.systemInstruction, /# Reply language: Hebrew\n/u);

    const noWords = scriptedModel([textTurn('')]);
    const { result } = await send(session._id, '2', noWords);
    assert.match(noWords.requests[0]!.systemInstruction, /# Reply language: Hebrew\n/u, 'keeps the conversation\'s language');
    // Nothing was added, so the backup answer says it did not understand rather than "your cart is empty".
    assert.equal(result.message.content, 'מצטער, לא הבנתי. מה תרצו לקנות?', 'the backup answer is in Hebrew too');
  });

  test('a spoken request answered after the backend recalculates stays in the language the voice model heard', async () => {
    const { session } = await createSession(testDb.db);
    const model = scriptedModel([
      functionCallTurn([{ name: 'updateCart', args: { operations: [{ op: 'add_items', requestText: REQUEST_TEXT, items: ITEMS }] } }]),
      textTurn('Added.'),
      request => {
        assert.match(request.systemInstruction, /# Reply language: Hebrew\n/u);
        assert.match(String(request.contents.at(-1)?.parts?.[0]?.text), /^SYSTEM NOTE: .*written in Hebrew\.$/su, 'the last turn the model sees repeats the language');
        return textTurn('');
      }
    ]);
    const result = await runShoppingAgent({
      db: testDb.db, sessionId: session._id, message: REQUEST, via: 'voice', language: 'he', model,
      matcher: { callModel: matcher.callModel, model: 'fake-matcher' }, emit: () => {}, signal: new AbortController().signal, limits: { retryDelayMs: 5 }
    });
    assert.equal(model.requests.length, 3, 'the backend asked for a final answer after recalculating');
    const lines = result.message.content.split('\n');
    assert.match(lines[0]!, /: ₪67\.26 עבור 4 פריטים, עמידה בהעדפות: \d\/\d\.$/u, 'the backup summary is in Hebrew');
    assert.equal(lines.at(-1), 'המחירים כוללים מבצעים. המחיר הסופי נקבע בקופה של החנות.');
  });

  test('model failures end the run with a clear error and an unlocked session', async () => {
    const { session } = await createSession(testDb.db);
    const broken: AgentModel = { name: 'broken', generate: async () => { throw new Error('API key not valid. Please pass a valid API key.'); } };
    const { result, events } = await send(session._id, 'I want milk', broken);
    assert.equal(result.status, 'failed');
    assert.equal(result.message.kind, 'error');
    assert.ok(events.some(event => event.type === 'agent.failed'));
    const stored = await collections.sessions(testDb.db).findOne({ _id: session._id });
    assert.equal(stored?.activeRun, null);
    assert.equal(stored?.messages.at(-1)?.kind, 'error');
    await assert.rejects(runShoppingAgent({
      db: testDb.db, sessionId: session._id, message: ' ', model: broken, matcher: { callModel: null, model: 'x' }, emit: () => {}, signal: new AbortController().signal
    }), /Type a message/u);
  });
});
