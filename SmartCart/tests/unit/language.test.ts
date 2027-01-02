import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fallbackSummary } from '@/lib/agent/agent';
import { buildSystemInstruction } from '@/lib/agent/prompts';
import { conversationLanguage, detectLanguage, LANGUAGES, parseLanguage, resolveSpokenLanguage } from '@/lib/i18n/language';
import { localizedQuantity, localizedStore, withLocalizedStores } from '@/lib/i18n/display';
import { messages } from '@/lib/i18n/messages';
import { validateDirectItems } from '@/lib/shopping/request-items';
import type { Cart } from '@/lib/shared/types';
import { cartItem } from '../helpers/fixtures';

function emptyCart(): Cart {
  const now = new Date('2026-11-19T10:00:00Z');
  return { _id: 'cart_x', sessionId: 's', revision: 3, itemsVersion: 5, mode: 'cheapest', budget: null, items: [], recipePlans: [], selectedStoreKey: null, calculation: null, createdAt: now, updatedAt: now, expiresAt: now };
}

describe('the customer\'s language comes from their words', () => {
  test('most words decide; brands, units and numbers inside a sentence do not', () => {
    assert.equal(detectLanguage('אני רוצה 2 ליטר חלב 3% של Tnuva'), 'he');
    assert.equal(detectLanguage('2 ק"ג עגבניות ו-500 ml שמנת'), 'he');
    assert.equal(detectLanguage('I want 2 liters of 3% milk, preferably Tnuva'), 'en');
    assert.equal(detectLanguage('add קוטג׳ please'), 'en');
    assert.equal(detectLanguage('بدي 2 لتر حليب 3% من Tnuva'), 'ar');
    assert.equal(detectLanguage('Хочу два литра молока Tnuva'), 'ru');
    assert.equal(detectLanguage('שָׁלוֹם'), 'he', 'vowel points stay part of the word');
  });

  test('a tie goes to the language that comes first; text without words has none', () => {
    assert.equal(detectLanguage('I want חלב תנובה'), 'en');
    assert.equal(detectLanguage('חלב תנובה please now'), 'he');
    for (const text of ['', '2', '3%', '👍', '...']) assert.equal(detectLanguage(text), null, text);
  });

  test('the conversation\'s language is the customer\'s latest message with words', () => {
    assert.equal(conversationLanguage([
      { role: 'user', content: 'אני רוצה חלב' },
      { role: 'user', content: 'I want milk' },
      { role: 'assistant', content: 'בטח, הוספתי חלב' },
      { role: 'user', content: '2' }
    ]), 'en');
    assert.equal(conversationLanguage([{ role: 'assistant', content: 'שלום' }]), null, 'only the customer\'s messages count');
    assert.equal(conversationLanguage([]), null);
  });

  test('the voice model\'s language names and codes are understood; anything else is ignored', () => {
    assert.equal(parseLanguage('Hebrew'), 'he');
    assert.equal(parseLanguage(' hebrew '), 'he');
    assert.equal(parseLanguage('he-IL'), 'he');
    assert.equal(parseLanguage('ar'), 'ar');
    assert.equal(parseLanguage('English'), 'en');
    assert.equal(parseLanguage('ru-RU'), 'ru');
    for (const value of ['French', 'heb', '', 42, null, undefined]) assert.equal(parseLanguage(value), null, String(value));
  });

  test('spoken language follows the current transcript ahead of the model tool argument', () => {
    assert.equal(resolveSpokenLanguage('רוטב עגבניות לبيتزا', 'he-IL', 'tomato sauce for pizza', 'English'), 'he');
    assert.equal(resolveSpokenLanguage('بدي صلصة بيتزا', '', 'רוטב לפיצה', 'Hebrew'), 'ar');
    assert.equal(resolveSpokenLanguage('2%', 'ru-RU', 'dva', 'English'), 'ru');
    assert.equal(resolveSpokenLanguage('אני רוצה חלב Tnuva', '', 'I want Tnuva milk', 'English'), 'he', 'one shared brand name does not make it the customer\'s words');
  });

  test('other people\'s words in the transcript do not change the language of the request', () => {
    assert.equal(resolveSpokenLanguage('شو عم تعمل هلأ؟ تعال لهون. תוסיף חלב', 'ar', 'תוסיף חלב', 'Hebrew'), 'he');
    assert.equal(resolveSpokenLanguage('Ты где сейчас, скоро приедешь домой? Add 2 liters of milk', '', 'Add 2 liters of milk', 'English'), 'en');
  });
});

describe('the agent replies in the customer\'s language', () => {
  test('the system instruction names the reply language after the cart data', () => {
    const instruction = buildSystemInstruction({ cart: emptyCart(), stores: [], today: '2026-11-25', pendingClarification: null, language: 'he' });
    assert.match(instruction, /# Reply language: Hebrew\nWrite your own sentences, questions, retailer names and option labels in Hebrew/u);
    assert.ok(instruction.indexOf('# Reply language') > instruction.indexOf('# Current cart'), 'not buried before the large cart JSON');
    assert.doesNotMatch(instruction, /English by default/u);
    assert.match(buildSystemInstruction({ cart: emptyCart(), stores: [], today: '2026-11-25', pendingClarification: null, language: 'ar' }), /# Reply language: Arabic\n/u);
  });

  test('a saved product the customer has to buy is never described to the model as being at home', () => {
    const pantry = (product: string, inStock: boolean) => ({ type: 'pantry' as const, topic: product, product, terms: [product],
      source: 'purchase' as const, confirmedFor: null, recordedAt: '2026-12-01T00:00:00.000Z', inStock });
    const instruction = buildSystemInstruction({ cart: emptyCart(), stores: [], today: '2026-11-25', pendingClarification: null, language: 'he',
      memory: [pantry('קמח לבן 1 ק"ג', false), pantry('שמרים יבשים', true)] });
    assert.doesNotMatch(instruction, /קמח לבן/u);
    assert.match(instruction, /may still be at home[^\n]*\n\["שמרים יבשים"\]/u);
  });

  test('the answer used when the model gives none is written in that language', () => {
    const stale: Cart = { ...emptyCart(), items: [cartItem({ product: 'milk', searchTerms: ['חלב'], quantity: { amount: 1, unit: 'l' } })] };
    for (const language of LANGUAGES) {
      assert.equal(detectLanguage(fallbackSummary(emptyCart(), language)), language, `empty cart in ${language}`);
      assert.equal(detectLanguage(fallbackSummary(stale, language)), language, `uncalculated cart in ${language}`);
    }
    assert.equal(fallbackSummary(emptyCart()), 'Your cart is empty. Tell me what you would like to buy.', 'English stays the default');
    assert.equal(fallbackSummary(emptyCart(), 'he'), 'העגלה שלך ריקה. ספרו לי מה תרצו לקנות.');
  });
});

test('Russian shopping quantities and qualifiers can be validated against the original words', () => {
  const requestText = 'два литра молока 3%';
  const [item] = validateDirectItems({ requestText, items: [{
    sourceText: requestText, product: 'молока', coreSearchTerm: 'חלב', quantity: { amount: 2, unit: 'l' },
    constraintEvidence: [{ sourceText: '3%', type: 'REQUIREMENT', kind: 'OTHER' }]
  }] }, `Хочу ${requestText}`);
  assert.deepEqual(item?.quantity, { amount: 2, unit: 'l' });
  assert.deepEqual(item?.requirements, ['3%']);
});

test('all four interface languages cover the same strings and placeholders', () => {
  const shape = (value: unknown, prefix = ''): string[] => typeof value === 'string' ?
    [`${prefix} ${(value.match(/\{\w+\}/gu) ?? []).sort().join(',')}`] :
    Object.entries(value as object).flatMap(([key, next]) => shape(next, `${prefix}.${key}`));
  for (const lang of LANGUAGES) {
    assert.equal(messages[lang].lang, lang);
    assert.equal(messages[lang].dir, lang === 'he' || lang === 'ar' ? 'rtl' : 'ltr');
    assert.deepEqual(shape(messages[lang]).sort(), shape(messages.en).sort());
  }
});

test('an answer names the stores in its own language', () => {
  assert.equal(withLocalizedStores(messages.he, 'הסל מוכן ב-**Shufersal (סניף 413)**: ₪31.80'), 'הסל מוכן ב-**שופרסל**: ₪31.80');
  assert.equal(withLocalizedStores(messages.ar, 'Rami Levy · store 039'), localizedStore(messages.ar, 'Rami Levy · store 039'));
  assert.equal(withLocalizedStores(messages.he, 'הסל ב-H. Cohen · store 035 זול יותר מ-Victory'), 'הסל ב-ח. כהן זול יותר מ-ויקטורי');
  // A name that only looks like one, and a chain SmartCart does not offer, stay as written.
  for (const text of ['עוגיות HX Cohen', 'קורנפלקס Super Sapir']) assert.equal(withLocalizedStores(messages.he, text), text);
});

test('a store is named without its branch number', () => {
  assert.equal(localizedStore(messages.en, 'Rami Levy · store 039'), 'Rami Levy');
  assert.equal(localizedStore(messages.he, 'Rami Levy · store 039 + Shufersal · store 413'), 'רמי לוי + שופרסל');
  const shown = (lang: 'en' | 'he' | 'ar' | 'ru', text: string) => withLocalizedStores(messages[lang], text);
  assert.equal(shown('en', 'Rami Levy · store 039: ₪67.26'), 'Rami Levy: ₪67.26');
  assert.equal(shown('en', '**Rami Levy** (store 039) beats Shufersal, branch 413.'), '**Rami Levy** beats Shufersal.');
  assert.equal(shown('he', 'הסל ברמי לוי (סניף 039) זול יותר משופרסל סניף 413.'), 'הסל ברמי לוי זול יותר משופרסל.');
  assert.equal(shown('ar', `السلة في ${messages.ar.retailerNames.rami_levy} فرع 39 جاهزة`), `السلة في ${messages.ar.retailerNames.rami_levy} جاهزة`);
  assert.equal(shown('ru', 'Rami Levy, филиал 039'), messages.ru.retailerNames.rami_levy);
  // Prices, amounts and ordinary words after a store name stay as they are.
  for (const text of ['Rami Levy 39 ₪', 'Shufersal, 413 g', 'Rami Levy (store pickup)', 'At Rami Levy, store 390 g in the fridge']) assert.equal(shown('en', text), text);
});

test('a counted unit is singular or plural as its language writes it', () => {
  const shown = (label: string) => (['he', 'en', 'ar', 'ru'] as const).map(lang => localizedQuantity(messages[lang], label));
  assert.deepEqual(shown('3 can'), ['3 פחיות', '3 cans', '3 علب', '3 бан.']);
  assert.deepEqual(shown('1 loaf'), ['1 כיכר', '1 loaf', '1 رغيف', '1 бух.']);
  assert.deepEqual(shown('2–3 carton').slice(0, 2), ['2–3 קרטונים', '2–3 cartons']);
  assert.deepEqual(shown('2 pack').slice(0, 2), ['2 אריזות', '2 packages']);
  assert.deepEqual(shown('1 pack').slice(0, 2), ['1 אריזה', '1 package']);
  // Arabic counts 11 and more in the singular.
  assert.equal(localizedQuantity(messages.ar, '12 units'), '12 وحدة');
  assert.equal(localizedQuantity(messages.ar, '6 units'), '6 وحدات');
  assert.deepEqual(shown('1.5 kg'), ['1.5 ק״ג', '1.5 kg', '1.5 كغ', '1.5 кг']);
  assert.equal(localizedQuantity(messages.he, 'one package'), messages.he.onePackage);
});
