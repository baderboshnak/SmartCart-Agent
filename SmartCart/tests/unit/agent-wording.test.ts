import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choicesInOtherLanguage, needsRecipeChoice } from '@/lib/agent/shopping-choices';
import { CLEAR_CART } from '@/lib/agent/tools';

test('emptying the cart needs the customer to say so', () => {
  for (const text of ['clear my cart', 'start the cart over', 'start over', 'תרוקן את הסל', 'תתחיל את הסל מחדש', 'תנקה את העגלה', 'תמחק הכל', 'להתחיל מחדש', 'أفرغ السلة', 'очисти корзину']) {
    assert.ok(CLEAR_CART.test(text), text);
  }
  for (const text of ['remove the milk', 'add milk to my cart', 'תוריד את החלב', 'תוסיף חלב לסל', 'מתי מתחיל המבצע', 'תוסיף קולה אפס לתוך הסל', 'احذف الحليب']) {
    assert.ok(!CLEAR_CART.test(text), text);
  }
});

test('a request to cook is recognised in every language', () => {
  for (const text of ['I want to make pizza', 'אני רוצה להכין פיצה', 'بدي اعمل بيتزا', 'أريد أن أطبخ لازانيا', 'хочу приготовить пиццу']) {
    assert.ok(needsRecipeChoice(text), text);
  }
  assert.ok(!needsRecipeChoice('תוסיף פיצה קפואה'));
});

test('choices must be written in the customer\'s language, except product and brand names', () => {
  const option = (title: string, description: string, productId?: string) => ({ title, description, productId } as never);
  assert.equal(choicesInOtherLanguage([option('פיצה קלאסית', 'קמח, שמרים וגבינה')], 'ar'), true);
  assert.equal(choicesInOtherLanguage([option('بيتزا كلاسيكية', 'طحين وخميرة وجبنة')], 'ar'), false);
  assert.equal(choicesInOtherLanguage([option('חלב תנובה 3%', 'حليب طازج', 'shufersal:1')], 'ar'), false);
  assert.equal(choicesInOtherLanguage([option('Barilla', 'פסטה איטלקית')], 'he'), false);
});
