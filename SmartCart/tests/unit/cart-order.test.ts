import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newestFirst } from '@/lib/client/cart-order';

test('the newest cart additions are shown first; one request keeps its own order', () => {
  const items = [
    { product: 'milk', addedAt: 100 },
    { product: 'flour', addedAt: 200 },
    { product: 'yeast', addedAt: 200 },
    { product: 'eggs', addedAt: 300 }
  ];
  assert.deepEqual(newestFirst(items).map(item => item.product), ['eggs', 'flour', 'yeast', 'milk']);
  assert.deepEqual(items.map(item => item.product), ['milk', 'flour', 'yeast', 'eggs'], 'the stored order is unchanged');
});
