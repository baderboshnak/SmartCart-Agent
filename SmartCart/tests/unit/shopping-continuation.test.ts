import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repeatsCartProduct } from '@/lib/agent/shopping-continuation';

const mozzarella = { product: 'מוצרלה מגורדת 22% שומן השף הלבן 200 גרם', searchTerms: ['מוצרלה'], original: { product: 'גבינה מוצרלה' } };
const schnitzel = { product: 'שניצל', searchTerms: ['שניצל'] };

test('a product type the cart does not have joins the cart without asking', () => {
  assert.equal(repeatsCartProduct([mozzarella], [schnitzel]), false);
  assert.equal(repeatsCartProduct([mozzarella], [{ name: 'חזה עוף', coreSearchTerm: 'חזה עוף' }]), false);
});

test('a product type the cart already has makes the destination unclear', () => {
  assert.equal(repeatsCartProduct([mozzarella, schnitzel], [{ product: 'שניצל חזה', coreSearchTerm: 'שניצל חזה', searchTerms: [] }]), true);
  assert.equal(repeatsCartProduct([mozzarella], [{ product: 'גבינה מוצרלה', coreSearchTerm: 'מוצרלה' }]), true);
  assert.equal(repeatsCartProduct([{ product: 'milk 3%', searchTerms: ['חלב'] }], [{ product: 'Milk', searchTerms: ['חלב 1%'] }]), true);
});
