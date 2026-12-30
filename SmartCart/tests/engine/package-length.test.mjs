import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countsPackages, interpretPackage, normalizeAmount } from '../../engine/smartcart-package.mjs';

const paper = (name, metres) => ({ name, package: { quantity: metres, unit: 'm', isWeighted: false } });
const pure = paper('נייר טואלט לילי פיור30גל', 517);
const plain = product => interpretPackage(product, { product: 'נייר טואלט', quantity: { amount: 0, unit: 'unspecified' } }, null);

test('a pack listed by its length is one sale package', () => {
  const { packageAmount, package: pkg } = plain(pure);
  assert.deepEqual(packageAmount, { family: 'length', base: 'm', amountBase: 517 });
  assert.deepEqual(pkg, { quantity: 517, unit: 'm', isWeighted: false });
  assert.equal(countsPackages('pack', packageAmount, false), true);
});

test('"32 units" of toilet paper never becomes 32 packs', () => {
  assert.equal(countsPackages('units', plain(pure).packageAmount, false), false);
  assert.equal(interpretPackage(pure, { quantity: { amount: 32, unit: 'units' } }, normalizeAmount(32, 'units')).packageAmount, null);
});

test('a roll count in the name still leads over the length', () => {
  const trio = paper('נייר טואלט לילי טריו לבן 32 גלילים', 485.8);
  assert.equal(plain(trio).packageAmount.family, 'count');
  assert.equal(plain(trio).packageAmount.amountBase, 32);
  assert.equal(interpretPackage(trio, { quantity: { amount: 32, unit: 'roll' } }, normalizeAmount(32, 'roll')).packageAmount.amountBase, 32);
});

test('"3M" in a product name is not a length', () => {
  const { packageAmount, packageInterpretation } = interpretPackage({ name: 'ספוג 3M', package: null }, {}, null);
  assert.equal(packageAmount, null);
  assert.deepEqual(packageInterpretation.evidence, []);
});
