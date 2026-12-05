import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RESTORE_CART } from '@/lib/shopping/cart-history';

test('restore requests are recognized in every Hebrew form', () => {
  for (const text of ['תשחזר את הסל הקודם', 'שחזר את העגלה', 'תחזיר לי את הסל הקודם', 'restore my last cart', 'אפשר לשחזר את הסל?']) {
    assert.match(text, RESTORE_CART, text);
  }
  assert.doesNotMatch('תשאיר את הסל', RESTORE_CART);
});
