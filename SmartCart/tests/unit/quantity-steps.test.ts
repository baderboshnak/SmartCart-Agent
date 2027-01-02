import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { packageStepOf, quantitySteps } from '@/lib/shopping/quantity-units';

describe('the − and + buttons of a product in the cart', () => {
  const steps = (amount: number, unit: string, packageStep?: number) => {
    const result = quantitySteps({ amount, unit }, packageStep);
    assert.ok(result);
    return [result.less, result.more].map(quantity => quantity && `${quantity.amount} ${quantity.unit}`);
  };

  test('one press buys one package less or more', () => {
    assert.deepEqual(steps(2, 'l', 1), ['1 l', '3 l']);
    assert.deepEqual(steps(24, 'units', 12), ['12 units', '36 units']);
    assert.deepEqual(steps(2, 'pack', 1), ['1 pack', '3 pack']);
    assert.deepEqual(steps(0.66, 'l', 0.33), ['0.33 l', '0.99 l']);
  });

  test('an amount between packages counts from what the store sends', () => {
    // 500 g is three packages of 200 g.
    assert.deepEqual(steps(500, 'g', 200), ['400 g', '800 g']);
    // 2 l is two bottles of 1.5 l.
    assert.deepEqual(steps(2, 'liters', 1.5), ['1.5 l', '4.5 l']);
  });

  test('without a package, weighed products go by an everyday amount', () => {
    assert.deepEqual(steps(1, 'kg'), ['0.5 kg', '1.5 kg']);
    assert.deepEqual(steps(1.2, 'kg'), ['1 kg', '1.5 kg']);
    assert.deepEqual(steps(300, 'g'), ['200 g', '400 g']);
    assert.deepEqual(steps(3, 'units'), ['2 units', '4 units']);
  });

  test('nothing is less than the smallest amount: − then removes the product', () => {
    assert.deepEqual(steps(12, 'units', 12), [null, '24 units']);
    assert.deepEqual(steps(0.5, 'kg'), [null, '1 kg']);
    assert.deepEqual(steps(0, 'unspecified', 1), [null, '2 pack']);
    assert.equal(quantitySteps({ amount: 2, unit: 'a handful' }), null);
  });

  test('a package is measured in the unit the customer used', () => {
    const line = (overrides: Record<string, unknown> = {}) => ({
      requestedQuantity: { amount: 2, unit: 'l' }, purchasedQuantity: { amount: 3000, unit: 'ml' }, packageCount: 2,
      products: [{ package: { amount: 1.5, unit: 'l', isWeighted: false } }], ...overrides
    }) as unknown as Parameters<typeof packageStepOf>[0];
    assert.equal(packageStepOf(line()), 1.5);
    assert.equal(packageStepOf(line({ requestedQuantity: { amount: 500, unit: 'ml' } })), 1500);
    assert.equal(packageStepOf(line({ products: [{ package: { amount: 1, unit: 'kg', isWeighted: true } }] })), undefined);
    assert.equal(packageStepOf(line({ products: [line().products[0], line().products[0]] })), undefined, 'two different products');
    assert.equal(packageStepOf(line({ purchasedQuantity: { amount: 2, unit: 'units' } })), undefined, 'bought by another measure');
  });
});
