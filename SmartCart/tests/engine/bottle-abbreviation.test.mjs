import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretPackage, normalizeRequestedQuantity } from '../../engine/smartcart-package.mjs';

const item = { product: 'מיץ תפוזים', searchTerms: ['מיץ תפוזים'], requirements: [], preferences: [], quantity: { amount: 1, unit: 'bottle' } };

test('"בק." in a catalog name is one bottle', () => {
  const product = { name: 'מיץ תפוזים סחוט בק.400מל', package: { quantity: 400, unit: 'ml' } };
  const result = interpretPackage(product, item, normalizeRequestedQuantity(item.quantity));
  assert.equal(result.packageAmount?.amountBase, 1);
});

test('"בק" inside a longer word is not a bottle', () => {
  const product = { name: 'בקלה מעושנת 200 גרם', package: { quantity: 200, unit: 'g' } };
  const result = interpretPackage(product, { ...item, product: 'בקלה', searchTerms: ['בקלה'] }, normalizeRequestedQuantity(item.quantity));
  assert.ok(!result.packageInterpretation.evidence.some(entry => entry.container), 'the name proves no bottle');
});
