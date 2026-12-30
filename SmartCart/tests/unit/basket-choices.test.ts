import assert from 'node:assert/strict';
import { test } from 'node:test';
import { basketsToCompare, preferencesExtraIls } from '@/lib/client/basket-choices';
import { formatExtraIls } from '@/lib/client/format';

const plain = [{ preferences: [] }];
const tnuva = [{ preferences: [] }, { preferences: ['Tnuva'] }];
const basket = (totalPriceIls: number, storeName = 'Rami Levy') => ({ totalPriceIls, storeName });

test('the two baskets are offered only when the preferences change something', () => {
  const different = { cheapest: basket(12.82), 'preferences-first': basket(14.4) };
  assert.equal(basketsToCompare({ items: tnuva, basketChoices: different }), different);
  assert.equal(basketsToCompare({ items: tnuva, basketChoices: { cheapest: basket(14.4), 'preferences-first': basket(14.4) } }), null,
    'the cheapest basket already meets the preferences');
  assert.equal(basketsToCompare({ items: plain, basketChoices: { cheapest: basket(14.4), 'preferences-first': basket(14.4) } }), null);
  assert.equal(basketsToCompare({ items: tnuva, basketChoices: null }), null);
  assert.equal(basketsToCompare({ items: tnuva, basketChoices: { cheapest: null, 'preferences-first': null } }), null);

  // A price that is not known yet is offered (with the update button) only when there are preferences.
  assert.ok(basketsToCompare({ items: tnuva, basketChoices: { cheapest: basket(14.4) } }));
  assert.equal(basketsToCompare({ items: plain, basketChoices: { cheapest: basket(14.4) } }), null);
  assert.ok(basketsToCompare({ items: tnuva, basketChoices: { cheapest: basket(14.4), 'preferences-first': null } }));
});

test('the preferences basket shows what it adds to the price', () => {
  assert.equal(preferencesExtraIls({ cheapest: basket(12.82), 'preferences-first': basket(14.4) }), 1.58);
  assert.equal(preferencesExtraIls({ cheapest: basket(12.82) }), 0);
  assert.equal(preferencesExtraIls({ cheapest: basket(12.82), 'preferences-first': null }), 0);
  assert.equal(formatExtraIls(1.58, 'en'), '+₪1.58');
  assert.match(formatExtraIls(1.58, 'he'), /\+1\.58/u);
});
