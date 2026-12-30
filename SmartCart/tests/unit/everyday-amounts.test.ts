import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AddItemsArgsSchema, withShopUnits } from '@/lib/agent/schemas';
import { validateDirectItems } from '@/lib/shopping/request-items';

/** What the wording means, whatever count unit Gemini sent for the same amount. */
function quantityOf(text: string, product: string, amount: number, unit: string) {
  const [item] = validateDirectItems({ requestText: text, items: [{ product, sourceText: text, coreSearchTerm: 'חלב', quantity: { amount, unit } }] }, text);
  return `${item!.quantity.amount} ${item!.quantity.unit}`;
}

test('everyday container words are a number of packages, in every language', () => {
  for (const [text, product, amount, expected] of [
    ['שתי צנצנות דבש', 'דבש', 2, '2 pack'], ["3 גביעי יוגורט", 'יוגורט', 3, '3 pack'], ['שני בקבוקי יין', 'יין', 2, '2 bottle'],
    ['2 jars of honey', 'honey', 2, '2 pack'], ['2 tins of corn', 'corn', 2, '2 can'], ['3 cups of yogurt', 'yogurt', 3, '3 pack'], ['a couple of onions', 'onions', 2, '2 units'],
    ['قنينتين زيت زيتون', 'زيت زيتون', 2, '2 bottle'], ['3 حبات بندورة', 'بندورة', 3, '3 units'], ['علبه تونة', 'تونة', 1, '1 pack'],
    ['три банки тунца', 'тунца', 3, '3 pack'], ['буханка хлеба', 'хлеба', 1, '1 loaf']
  ] as const) assert.equal(quantityOf(text, product, amount, 'units'), expected, text);
});

test('part of a kilo is never rounded up to a whole one', () => {
  for (const [text, product, amount] of [
    ['רבע קילו גבינה צהובה', 'גבינה צהובה', 0.25], ['שלושת רבעי קילו בשר טחון', 'בשר טחון', 0.75], ['קילו ורבע עגבניות', 'עגבניות', 1.25],
    ['a quarter kilo of cheese', 'cheese', 0.25], ['ربع كيلو جبنة', 'جبنة', 0.25], ['полкило сыра', 'сыра', 0.5], ['полтора кило сыра', 'сыра', 1.5]
  ] as const) {
    assert.equal(quantityOf(text, product, amount, 'kg'), `${amount} kg`, text);
    assert.throws(() => quantityOf(text, product, 1, 'kg'), /changes the explicit quantity/u, text);
  }
});

test('a bare count stays a count, so 30 eggs are not 30 packs', () => {
  for (const [text, product, amount] of [['שלושים ביצים', 'ביצים', 30], ['two dozen eggs', 'eggs', 24], ['десяток яиц', 'яиц', 10]] as const) {
    for (const unit of ['pack', 'carton', 'units']) assert.equal(quantityOf(text, product, amount, unit), `${amount} units`, `${text} as ${unit}`);
  }
  assert.throws(() => quantityOf('שלושים ביצים', 'ביצים', 20, 'units'), /changes the explicit quantity/u);
});

test('a vague amount is one package', () => {
  for (const [text, product] of [['כמה עגבניות', 'עגבניות'], ['עוד חלב', 'חלב'], ['a few onions', 'onions'], ['شوية بندورة', 'بندورة']] as const) {
    assert.equal(quantityOf(text, product, 0, 'unspecified'), '0 unspecified', text);
  }
});

test('a six-pack is six pieces, however Gemini counted it', () => {
  for (const [text, product, pieces] of [
    ['שישיית מים מינרליים', 'מים מינרליים', 6], ['שתי שישיות מים', 'מים', 12], ['2 שישיות של בירה', 'בירה', 12], ['רביעיית טונה', 'טונה', 4],
    ['a six-pack of water', 'water', 6], ['6 pack of beer', 'beer', 6], ['two six packs of cola', 'cola', 12]
  ] as const) {
    for (const [amount, unit] of [[1, 'pack'], [0, 'unspecified'], [pieces, 'units']] as const) {
      assert.equal(quantityOf(text, product, amount, unit), `${pieces} units`, `${text} as ${amount} ${unit}`);
    }
  }
  assert.equal(quantityOf('6 packs of pasta', 'pasta', 6, 'pack'), '6 pack');
});

test('a unit word from the customer is read as its shop unit', () => {
  const units = (...words: string[]) => (withShopUnits({ items: words.map(unit => ({ quantity: { amount: 1, unit } })) }) as
    { items: Array<{ quantity: { unit: string } }> }).items.map(item => item.quantity.unit);
  assert.deepEqual(units('jar', 'צנצנת', 'grams', 'קילו', 'liter', 'piece', 'tin', 'pack'), ['pack', 'pack', 'g', 'kg', 'l', 'units', 'can', 'pack']);
  assert.deepEqual(units('cup', 'tbsp'), ['pack', 'tbsp'], 'a cup of yogurt is a package, a spoon is not sold');
  const recipe = { recipe: { ingredients: [{ quantity: { amount: 2, unit: 'cup' } }] } };
  assert.deepEqual(withShopUnits(recipe), recipe, 'a cup of flour in a recipe is a kitchen measure');
  const args = { requestText: 'a jar of honey', items: [{ sourceText: 'a jar of honey', product: 'honey', coreSearchTerm: 'דבש', quantity: { amount: 1, unit: 'jar' } }] };
  assert.ok(AddItemsArgsSchema.safeParse(withShopUnits(args)).success);
});
