import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { Db } from 'mongodb';
import type { Page } from 'playwright';
import { decryptJson, encryptJson, parseSessionKey } from '@/lib/checkout/crypto';
import { basketStockIssues, prepareWizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import type { SupplierProduct } from '@/lib/catalog/supplier-products';
import { changesByHand, movedBefore, parseMove } from '@/lib/client/basket-moves';
import { ramiLevyBasketUrl, resolveProductLinks, shufersalCodeCandidates } from '@/lib/checkout/links';
import { basketTransferLines, loginToStore, transferBasket } from '@/lib/checkout/service';
import { transferToShufersal } from '@/lib/checkout/shufersal';
import { transferToRamiLevy } from '@/lib/checkout/rami-levy';
import type { ProductLink } from '@/lib/checkout/types';
import type { Cart } from '@/lib/shared/types';
import type { Basket, BasketResult } from '@engine/smartcart-basket-optimizer.mjs';
import type { QuantityPriceOptions } from '@engine/smartcart-quantity-price.mjs';
import { applyBasketStock, checkBasketStock } from '@/lib/shopping/basket-stock';

const product = (productCode: string | null, packageCount: number) => ({ productCode, productName: `name ${productCode}`, packageCount });

function cartWithBasket(retailer: string, items: Array<{ products: ReturnType<typeof product>[] }>): Cart {
  const basket = { storeKey: `${retailer}:1:001:039`, retailer, items };
  return {
    items: [{ id: 'a' }],
    itemsVersion: 3,
    selectedStoreKey: null,
    calculation: { status: 'COMPLETE', itemsVersion: 3, mode: 'cheapest', result: { recommendedBasket: basket, storeComparisons: [] } }
  } as unknown as Cart;
}

test('basket lines merge equal products and retain products without a store code for a warning', () => {
  const cart = cartWithBasket('rami_levy', [
    { products: [product('7290004131074', 2)] },
    { products: [product('7290004131074', 1), product(null, 4), product('1415290', 1)] }
  ]);
  const { retailer, lines, uncoded } = basketTransferLines(cart);
  assert.equal(retailer, 'rami_levy');
  assert.deepEqual(lines.map(line => [line.productCode, line.packageCount]), [['7290004131074', 3], ['1415290', 1]]);
  assert.deepEqual(uncoded.map(line => [line.productCode, line.name, line.packageCount]), [[null, 'name null', 4]]);
  assert.match(uncoded[0]!.url, /q=name%20null/u);
});

test('only Shufersal and Rami Levy baskets can be sent', () => {
  assert.throws(() => basketTransferLines(cartWithBasket('victory', [{ products: [product('1', 1)] }])), /not supported/u);
});

test('Keshet Teamim hands off the verified basket with exact quantities and lists products that need manual adding', async () => {
  const packed = (code: string, quantity: number) => ({ ...product(code, quantity), package: { isWeighted: false } });
  const weighted = { ...product('123', 1), productName: 'Apples', package: { isWeighted: true } };
  const cart = cartWithBasket('keshet_teamim', [
    { products: [packed('7290004131074', 2), weighted] },
    { products: [packed('7290004131074', 1), packed('7290000066134', 2)] }
  ]);
  cart.revision = 7;
  const store = 'keshet_teamim:1:001:039';
  const url = 'https://www.keshet-teamim.co.il/?basket=fixture';
  let requests = 0;
  const provider: typeof fetch = async (input, init) => {
    requests++;
    const request = new URL(String(input));
    assert.equal(request.origin, 'https://wizstore.co.il');
    assert.equal(request.searchParams.get('chain'), 'קשת טעמים');
    assert.equal(request.searchParams.get('items'), '3 7290004131074|2 7290000066134');
    assert.equal(new Headers(init?.headers).get('x-api-key'), 'fixture-key');
    return Response.json({ data: { url, add_manually: ['Eggs'] } });
  };
  await assert.rejects(prepareWizStoreHandoff(cart, 6, store, 'fixture-key', provider), /cart changed/u);
  await assert.rejects(prepareWizStoreHandoff(cart, 7, 'keshet_teamim:1:001:020', 'fixture-key', provider), /complete basket/u);
  assert.deepEqual(await prepareWizStoreHandoff(cart, 7, store, 'fixture-key', provider), {
    url, addManually: ['Apples', 'Eggs'], replacesExistingCart: false
  });
  assert.equal(requests, 1);
  await assert.rejects(prepareWizStoreHandoff(cart, 7, store, 'fixture-key', async () =>
    Response.json({ data: { url: 'https://www.victoryonline.co.il/' } })), /Could not prepare/u);
});

test('WizStore uses the selected retail chain and permits its own storefront only', async () => {
  const packed = { ...product('7290000041445', 2), package: { isWeighted: false } };
  const cart = cartWithBasket('victory', [{ products: [packed] }]);
  const url = 'https://www.victoryonline.co.il/?cart=fixture';
  const result = await prepareWizStoreHandoff(cart, cart.revision, 'victory:1:001:039', 'fixture-key', async input => {
    const request = new URL(String(input));
    assert.equal(request.searchParams.get('chain'), 'ויקטורי');
    assert.equal(request.searchParams.get('items'), '2 7290000041445');
    return Response.json({ data: { url } });
  });
  assert.equal(result.url, url);
});

test('WizStore checkout identifies stock omissions without treating unchecked products as out of stock', () => {
  const milk = { ...product('7290004131074', 2), productId: 'milk', package: { isWeighted: false } };
  const bread = { ...product('7290000041445', 1), productId: 'bread', package: { isWeighted: false } };
  const eggs = { ...product('7290000066134', 1), productId: 'eggs', package: { isWeighted: false } };
  const basket = { items: [{ itemIndex: 0, products: [milk, bread] }, { itemIndex: 1, products: [eggs] }] } as unknown as Basket;
  const stock = (status: 'inStock' | 'outOfStock', purchaseLimit?: number): SupplierProduct => ({
    name: null, imageUrl: null, url: null, online: true,
    offer: { stock: status, purchaseLimit, priceIls: null, checkedAt: new Date().toISOString() }
  });
  assert.deepEqual(basketStockIssues(basket, ['breakfast', 'eggs'], { milk: stock('inStock', 1), bread: stock('outOfStock') }), [
    { itemId: 'breakfast', productId: 'milk', product: milk.productName, status: 'quantityUnavailable' },
    { itemId: 'breakfast', productId: 'bread', product: bread.productName, status: 'outOfStock' }
  ]);
  assert.deepEqual(basketStockIssues(basket, ['breakfast', 'eggs'], {}), []);
});

test('Shufersal accepts WizStore SKU aliases and rejects a silently changed quantity', async () => {
  const products = [
    { ...product('7290000066318', 2), package: { isWeighted: false } },
    { ...product('7290110115845', 1), package: { isWeighted: false } }
  ];
  const cart = cartWithBasket('shufersal', [{ products }]);
  const store = 'shufersal:1:001:039';
  const base = 'https://www.shufersal.co.il/online/he/affiliate?items=';
  const response = (items: string, add_manually: string[] = []) => async () => Response.json({ data: { url: base + items, add_manually } });
  assert.ok((await prepareWizStoreHandoff(cart, cart.revision, store, 'fixture-key',
    response('P_7290110115845:1:true,P_66318:2:true'))).url);
  await assert.rejects(prepareWizStoreHandoff(cart, cart.revision, store, 'fixture-key', response('P_66318:2:true')), /Could not prepare/u);
  await assert.rejects(prepareWizStoreHandoff(cart, cart.revision, store, 'fixture-key',
    response('P_66318:1:true,P_7290110115845:1:true')), /Could not prepare/u);
  const partial = await prepareWizStoreHandoff(cart, cart.revision, store, 'fixture-key',
    response('P_66318:2:true', ['Coca-Cola']));
  assert.deepEqual(partial.addManually, ['Coca-Cola']);
});

test('Rami Levy sends exact quantities to WizStore and flags cart replacement', async () => {
  const milk = { ...product('7290004131074', 2), productId: 'milk', package: { isWeighted: false } };
  const bread = { ...product('7290000041445', 1), productId: 'bread', package: { isWeighted: false } };
  const cart = cartWithBasket('rami_levy', [{ products: [milk, bread, milk] }]);
  const store = 'rami_levy:1:001:039';
  const url = 'https://www.rami-levy.co.il/he/basket?items=7290004131074,4;7290000041445,1';
  const handoff = await prepareWizStoreHandoff(cart, cart.revision, store, 'fixture-key', async input => {
    const request = new URL(String(input));
    assert.equal(request.searchParams.get('chain'), 'רמי לוי');
    assert.equal(request.searchParams.get('items'), '4 7290004131074|1 7290000041445');
    return Response.json({ data: { url } });
  });
  assert.deepEqual(handoff, { url, addManually: [], replacesExistingCart: true });
});

test('adding to a Rami Levy cart sends the earlier products again, with the basket quantities winning', async () => {
  const packed = (code: string | null, quantity: number) => ({ ...product(code, quantity), package: { isWeighted: false } });
  const cart = cartWithBasket('rami_levy', [{ products: [packed('7290004131074', 3)] }]);
  const earlier = [packed('7290004131074', 2), packed('7290000066134', 1), { ...packed('123', 1), package: { isWeighted: true } }];
  const kept = earlier.map(({ productCode, productName, packageCount, package: pack }) => ({ productCode, productName, packageCount, package: pack }));
  const handoff = await prepareWizStoreHandoff(cart, cart.revision, 'rami_levy:1:001:039', 'fixture-key', async input => {
    assert.equal(new URL(String(input)).searchParams.get('items'), '3 7290004131074|1 7290000066134');
    return Response.json({ data: { url: 'https://www.rami-levy.co.il/he/basket?items=fixture' } });
  }, kept);
  assert.deepEqual(handoff.addManually, ['name 123'], 'a weighed product cannot be sent, so it is named');
});

test('the last move to a retailer tells which products the basket no longer has', () => {
  const moved = (productId: string, packageCount = 1) => ({ productId, packageCount, name: productId });
  assert.equal(parseMove(null), null, 'nothing moved yet');
  assert.deepEqual(parseMove('3f0c1c1e-0000-4000-8000-000000000000'), [], 'moves saved before products were listed');
  assert.deepEqual(parseMove(JSON.stringify([moved('a:1'), { productId: 'a:2' }, null, moved('a:3', 0)])), [moved('a:1')]);
  const last = [moved('rami_levy:1:001:039:7290004131074', 2), moved('rami_levy:1:001:039:7290000066134')];
  assert.deepEqual(movedBefore(last, [moved('rami_levy:1:001:050:7290004131074', 5)]), [last[1]], 'another branch sells the same barcode');
  assert.deepEqual(movedBefore(null, last), []);
});

test('only removed products and other quantities are left for the customer to change at the store', () => {
  const moved = (code: string, packageCount: number, branch = '413') => ({ productId: `shufersal:1:002:${branch}:${code}`, packageCount, name: `name ${code}` });
  const last = [moved('1', 2), moved('2', 3), moved('3', 1), moved('4', 1), moved('6', 1), moved('6', 1)];
  const basket = [moved('1', 5), moved('2', 1), moved('4', 1, '050'), moved('05', 1), moved('6', 2)];
  assert.deepEqual(changesByHand(last, basket).map(({ name, from, to }) => [name, from, to]),
    [['name 1', 2, 5], ['name 2', 3, 1], ['name 3', 1, 0]], 'a new product and the same total need nothing');
  assert.deepEqual(changesByHand(basket, basket), []);
  assert.deepEqual(changesByHand(null, basket), [], 'nothing was moved before');
});

test('the legacy store login and cart transfer paths cannot run for WizStore retailers', async () => {
  const db = {} as Db;
  for (const retailer of ['shufersal', 'rami_levy'] as const) {
    const merchant = retailer === 'shufersal' ? { retailer, username: 'fixture@example.org', password: 'fixture' }
      : { retailer, username: 'fixture@example.org' };
    const cart = cartWithBasket(retailer, [{ products: [product('7290004131074', 2)] }]);
    await assert.rejects(loginToStore(db, 'test-session', merchant), { code: 'USE_WIZSTORE_CHECKOUT' });
    await assert.rejects(transferBasket(db, 'test-session', cart), { code: 'USE_WIZSTORE_CHECKOUT' });
  }
});

test('retailer links exclude products reported out of stock', async () => {
  const lines = [{ productCode: '7290000041445', name: 'Cottage cheese', packageCount: 1 }];
  const shufersal = await resolveProductLinks('shufersal', lines, {
    ramiLevyStore: 331, fetch: async () => new Response('<link itemprop="availability" href="https://schema.org/OutOfStock">')
  });
  const ramiLevy = await resolveProductLinks('rami_levy', lines, {
    ramiLevyStore: 331, fetch: async () => Response.json({ data: [{ id: 4, barcode: lines[0]!.productCode, available_in: [332] }] })
  });
  assert.equal(shufersal[0]?.availableOnline, false);
  assert.equal(ramiLevy[0]?.availableOnline, false);
});

test('pricing replaces an out-of-stock choice using only confirmed offers for the affected line', () => {
  const storeKey = 'shufersal:1:001:039';
  const unavailable = { productId: 'tara', status: 'CALCULATED_FIXED_PACKAGES' };
  const unknown = { productId: 'unchecked', status: 'CALCULATED_FIXED_PACKAGES' };
  const confirmed = { productId: 'confirmed', status: 'CALCULATED_FIXED_PACKAGES' };
  const basket = { items: [{ itemIndex: 0, products: [unavailable] }] };
  const result = { storeComparisons: [{ storeKey, cheapest: basket, preferencesFirst: basket }] } as unknown as BasketResult;
  const affected = { storeKey, options: [unavailable, unknown, confirmed], bestFixedPackage: unavailable };
  const unaffected = { storeKey, options: [unknown] };
  const unchecked = { storeKey, options: [unknown, confirmed], bestFixedPackage: unknown };
  const files = [{ stores: [affected] }, { stores: [unaffected] }, { stores: [unchecked] }] as unknown as QuantityPriceOptions[];
  applyBasketStock(files, result, { unavailable: new Set([unavailable.productId]), confirmed: { confirmed: new Date().toISOString() } });
  assert.deepEqual(affected.options, [confirmed]);
  assert.equal(affected.bestFixedPackage, confirmed);
  assert.deepEqual(unaffected.options, [unknown]);
  assert.deepEqual(unchecked.options, [confirmed]);
});

test('Rami Levy is asked about every fitting product, and a long list leaves no line out', async () => {
  const nothingShown = { storeComparisons: [], excludedStores: [] } as unknown as BasketResult;
  const asked = async (retailer: string, lines: number, options: number) => {
    const files = Array.from({ length: lines }, (_, line) => ({ stores: [{ retailer, options: Array.from({ length: options }, (_, place) => ({ productId: `${line}:${place}` })) }] }));
    let ids: string[] = [];
    await checkBasketStock({} as Db, nothingShown, files as unknown as QuantityPriceOptions[], async (_, products) => { ids = products; return {}; });
    return ids;
  };
  assert.equal((await asked('rami_levy', 2, 45)).length, 90);
  const long = await asked('rami_levy', 30, 50);
  assert.equal(long.length, 400);
  assert.deepEqual(new Set(long.slice(0, 30).map(id => id.split(':')[1])), new Set(['0']), 'the cheapest of every line comes first');
  assert.equal(new Set(long.map(id => id.split(':')[0])).size, 30);
  assert.equal((await asked('shufersal', 20, 50)).length, 24);
});

test('a stale calculation cannot be sent', () => {
  const cart = cartWithBasket('shufersal', [{ products: [product('1', 1)] }]);
  cart.itemsVersion = 4;
  assert.throws(() => basketTransferLines(cart), /no complete, verified basket/u);
});

test('Shufersal verifies each exact saved quantity even when one update fails', async () => {
  const products: ProductLink[] = [1, 2].map(code => ({
    productCode: String(code), onlineCode: `P_${code}`, name: `Product ${code}`, packageCount: 2,
    availableOnline: true, stock: 'inStock', url: `https://www.shufersal.co.il/online/he/p/P_${code}`
  }));
  const firstEntry = { entryNumber: '0', quantity: 3 };
  const reads = [true, { P_1: firstEntry }, { P_1: firstEntry, P_2: { entryNumber: '1', quantity: 2 } }];
  const updates: unknown[] = [];
  const page = {
    goto: async () => {},
    evaluate: async (_fn: unknown, update?: { code: string }) => {
      if (!update) return reads.shift();
      updates.push(update);
      if (update.code === 'P_1') throw new Error('Network error');
    }
  } as unknown as Page;

  const { lines: result, managed } = await transferToShufersal(page, products);
  assert.deepEqual(updates, [{ code: 'P_1', quantity: 2, entryNumber: '0' }, { code: 'P_2', quantity: 2, entryNumber: null }]);
  assert.deepEqual(result.map(line => line.status), ['FAILED', 'ADDED']);
  assert.match(result[0]!.detail!, /shows 3 of 2/u);
  assert.deepEqual(managed, { P_2: { quantity: 2, productCode: '2' } });
});

test('Shufersal skips unconfirmed stock and preserves the previously managed line', async () => {
  const products: ProductLink[] = [{
    productCode: '1', onlineCode: 'P_1', name: 'Product 1', packageCount: 2,
    availableOnline: true, stock: 'unknown', url: 'https://www.shufersal.co.il/online/he/p/P_1'
  }, {
    productCode: '2', onlineCode: 'P_2', name: 'Product 2', packageCount: 1,
    availableOnline: true, stock: 'inStock', url: 'https://www.shufersal.co.il/online/he/p/P_2'
  }];
  const managed = { P_1: { quantity: 1, productCode: '1' } };
  const cart = { P_1: { entryNumber: '0', quantity: 1 } };
  const reads: unknown[] = [true, cart, cart];
  const updates: unknown[] = [];
  const page = {
    goto: async () => {},
    evaluate: async (_fn: unknown, update?: unknown) => {
      if (!update) return reads.shift();
      updates.push(update);
    }
  } as unknown as Page;

  const outcome = await transferToShufersal(page, products, { managed, existing: 'replace' });
  assert.deepEqual(updates, []);
  assert.deepEqual(outcome.managed, managed);
  assert.equal(outcome.lines[0]?.status, 'STOCK_UNCONFIRMED');
});

test('Rami Levy does not write or replace a cart if any requested barcode lacks stock confirmation', async () => {
  const lines = [
    { productCode: '7290004131074', name: 'Milk', packageCount: 2 },
    { productCode: '7290000041445', name: 'Cheese', packageCount: 1 }
  ];
  const managed = { '8': { quantity: 3, productCode: '1234' } };
  let calls = 0;
  const page = {
    url: () => 'https://www.rami-levy.co.il/he',
    waitForFunction: async () => true,
    waitForLoadState: async () => {},
    evaluate: async () => {
      assert.equal(++calls, 1, 'only the stock lookup can run for a blocked basket');
      return { found: [[lines[0]!.productCode, { id: '3', branches: [331] }]], store: 331 };
    }
  } as unknown as Page;
  const outcome = await transferToRamiLevy(page, lines, 331, { managed, existing: 'replace' });
  assert.deepEqual(outcome.managed, managed);
  assert.equal(outcome.removed, 0);
  assert.deepEqual(outcome.lines.map(line => [line.productCode, line.status]), [[lines[1]!.productCode, 'STOCK_UNCONFIRMED']]);
});

test('Shufersal removes what an earlier basket added, but not products the customer changed or another order keeps', async () => {
  const products: ProductLink[] = [{
    productCode: '1', onlineCode: 'P_1', name: 'Product 1', packageCount: 1,
    availableOnline: true, stock: 'inStock', url: 'https://www.shufersal.co.il/online/he/p/P_1'
  }];
  const cart = {
    P_1: { entryNumber: '0', quantity: 1 },
    P_7: { entryNumber: '1', quantity: 1 },
    P_8: { entryNumber: '2', quantity: 3 },
    P_9: { entryNumber: '3', quantity: 2 },
    P_6: { entryNumber: '4', quantity: 1 }
  };
  const { P_7: _removed7, P_9: _removed9, ...left } = cart;
  const reads: unknown[] = [true, cart, cart, left];
  const updates: unknown[] = [];
  const page = {
    goto: async () => {},
    evaluate: async (_fn: unknown, update?: { code: string }) => { if (!update) return reads.shift(); updates.push(update); }
  } as unknown as Page;
  const outcome = await transferToShufersal(page, products, {
    managed: {
      P_7: { quantity: 1, productCode: '7' }, P_8: { quantity: 2, productCode: '8' },
      P_9: { quantity: 2, productCode: '9' }, P_6: { quantity: 1, productCode: '6' }
    },
    keep: ['6'],
    // P_8: the customer changed its quantity, so it is theirs now; they chose to keep it earlier.
    keptExisting: ['P_8']
  });
  // Highest entry first, so removing one line does not renumber the next.
  assert.deepEqual(updates, [{ code: 'P_9', quantity: 0, entryNumber: '3' }, { code: 'P_7', quantity: 0, entryNumber: '1' }]);
  assert.equal(outcome.removed, 2);
  assert.deepEqual(outcome.managed, { P_6: { quantity: 1, productCode: '6' }, P_1: { quantity: 1, productCode: '1' } });
});

test('products already in the store cart wait for the customer: keep them, or replace them with the basket', async () => {
  const products: ProductLink[] = [{
    productCode: '1', onlineCode: 'P_1', name: 'Product 1', packageCount: 1,
    availableOnline: true, stock: 'inStock', url: 'https://www.shufersal.co.il/online/he/p/P_1'
  }];
  const own = { P_5: { entryNumber: '0', quantity: 2 }, P_6: { entryNumber: '1', quantity: 1 } };
  const fakePage = (reads: unknown[], updates: unknown[]) => ({
    goto: async () => {},
    evaluate: async (_fn: unknown, update?: { code: string }) => { if (!update) return reads.shift(); updates.push(update); }
  } as unknown as Page);

  const askUpdates: unknown[] = [];
  const asked = await transferToShufersal(fakePage([true, own], askUpdates), products);
  assert.deepEqual(asked.existing, ['P_5', 'P_6']);
  assert.deepEqual(askUpdates, [], 'nothing is written before the customer answers');

  const keepUpdates: unknown[] = [];
  const withNew = { ...own, P_1: { entryNumber: '2', quantity: 1 } };
  const keptOutcome = await transferToShufersal(fakePage([true, own, withNew], keepUpdates), products, { existing: 'keep' });
  assert.equal(keptOutcome.existing, null);
  assert.deepEqual(keepUpdates, [{ code: 'P_1', quantity: 1, entryNumber: null }]);
  assert.deepEqual(keptOutcome.keptExisting, ['P_5', 'P_6']);
  // Asked once: the same products do not ask again.
  const again = await transferToShufersal(fakePage([true, withNew, withNew], []), products, { keptExisting: keptOutcome.keptExisting });
  assert.equal(again.existing, null);

  const replaceUpdates: unknown[] = [];
  const replaced = await transferToShufersal(fakePage([true, own, withNew, { P_1: withNew.P_1 }], replaceUpdates), products, { existing: 'replace' });
  assert.deepEqual(replaceUpdates, [
    { code: 'P_1', quantity: 1, entryNumber: null },
    { code: 'P_6', quantity: 0, entryNumber: '1' },
    { code: 'P_5', quantity: 0, entryNumber: '0' }
  ]);
  assert.equal(replaced.removed, 2);
  assert.deepEqual(replaced.keptExisting, []);
});

test('Rami Levy basket import sends normalized barcodes and exact package quantities', () => {
  const imported = ramiLevyBasketUrl([product('0001415290', 1), product('7290004131074', 2), product('1415290', 3)]);
  assert.ok(imported);
  const url = new URL(imported);
  assert.equal(url.origin, 'https://www.rami-levy.co.il');
  assert.equal(url.pathname, '/he/basket');
  assert.equal(url.searchParams.get('items'), '1415290,4;7290004131074,2');
  assert.equal(ramiLevyBasketUrl([]), null);
  assert.equal(ramiLevyBasketUrl([product(null, 1)]), null);
  assert.equal(ramiLevyBasketUrl([product('12,1;34', 1)]), null);
  assert.equal(ramiLevyBasketUrl([product('12', 0.5)]), null);
});

test('Shufersal online code candidates: full barcode first, then the short form of Israeli barcodes', () => {
  // Real pairs seen on shufersal.co.il: 7290000042015 is P_42015, 7290006199218 is P_6199218.
  assert.deepEqual(shufersalCodeCandidates('7290000042015'), ['P_7290000042015', 'P_42015']);
  assert.deepEqual(shufersalCodeCandidates('7290006199218'), ['P_7290006199218', 'P_6199218']);
  assert.deepEqual(shufersalCodeCandidates('800897255145'), ['P_800897255145']);
  assert.deepEqual(shufersalCodeCandidates('P_522319'), ['P_522319']);
});

test('Shufersal links use the code whose product page exists, and fall back to a search', async () => {
  const exists = new Set(['P_42015', 'P_7290012497889']);
  const fakeFetch = (async (url: string) => new Response(null, { status: exists.has(String(url).split('/p/')[1] ?? '') ? 301 : 404 })) as typeof fetch;
  const links = await resolveProductLinks('shufersal', [
    { productCode: '7290000042015', name: 'חלב', packageCount: 2 },
    { productCode: '7290012497889', name: 'אומגה', packageCount: 1 },
    { productCode: '800897221768', name: 'עפרון', packageCount: 1 }
  ], { ramiLevyStore: 331, fetch: fakeFetch });
  assert.deepEqual(links.map(link => [link.onlineCode, link.availableOnline]), [['P_42015', true], ['P_7290012497889', true], [null, false]]);
  assert.equal(links[0]!.url, 'https://www.shufersal.co.il/online/he/p/P_42015');
  assert.match(links[2]!.url, /\/search\?text=/u);
});

test('Shufersal checkout reads the current canonical product page even with a cached product link', async () => {
  const lines = [{ productCode: '800897255198', name: 'Product', packageCount: 1 }];
  const canonical = '/online/he/Product/p/P_800897255198';
  const redirect = () => new Response(null, { status: 301, headers: { Location: canonical } });
  const [guest] = await resolveProductLinks('shufersal', lines, { ramiLevyStore: 331, fetch: async () => redirect() });
  const [checkout] = await resolveProductLinks('shufersal', lines, {
    ramiLevyStore: 331, fresh: true, fetch: async url => String(url).endsWith(canonical)
      ? new Response('<link itemprop="availability" href="https://schema.org/InStock"><input data-max-qty = "5">')
      : redirect()
  });
  assert.equal(guest?.stock, 'unknown');
  assert.equal(checkout?.stock, 'inStock');
  assert.equal(checkout?.purchaseLimit, 5);
});

test('Rami Levy links come from one barcode lookup in the online store', async () => {
  let calls = 0;
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.store, 331);
    assert.equal(body.itemsBy, 'barcode');
    return Response.json({ data: [{ id: 3025, barcode: 7290004131074 }] });
  }) as typeof fetch;
  const links = await resolveProductLinks('rami_levy', [
    { productCode: '7290004131074', name: 'חלב', packageCount: 2 },
    { productCode: '7290000525969', name: 'מיץ', packageCount: 1 }
  ], { ramiLevyStore: 331, fetch: fakeFetch });
  assert.equal(calls, 1);
  assert.deepEqual(links.map(link => [link.onlineCode, link.availableOnline]), [['3025', true], [null, false]]);
});

test('retailer lookup errors preserve search links without claiming products are unavailable', async () => {
  const line = { productCode: '800897255199', name: 'Test product', packageCount: 3 };
  const fetch = async () => new Response(null, { status: 503 });
  for (const retailer of ['shufersal', 'rami_levy'] as const) {
    const [link] = await resolveProductLinks(retailer, [line], { ramiLevyStore: 331, fetch });
    assert.equal(link?.onlineCode, null);
    assert.equal(link?.lookupFailed, true);
    assert.match(link?.url ?? '', /Test%20product/u);
  }
});

test('Shufersal checks the alternate code after a failed lookup', async () => {
  const [link] = await resolveProductLinks('shufersal', [
    { productCode: '7290000009999', name: 'Short code product', packageCount: 1 }
  ], { ramiLevyStore: 331, fetch: async url => new Response(null, {
    status: String(url).endsWith('/P_9999') ? 200 : 503
  }) });
  assert.equal(link?.onlineCode, 'P_9999');
  assert.equal(link?.availableOnline, true);
});

test('store sessions are encrypted and bound to their owner', () => {
  const key = parseSessionKey(randomBytes(32).toString('base64'));
  const state = { cookies: [{ name: 'JSESSIONID', value: 'secret' }], origins: [] };
  const sealed = encryptJson(state, key, 'session-a:shufersal');
  assert.ok(!sealed.includes('secret'));
  assert.deepEqual(decryptJson(sealed, key, 'session-a:shufersal'), state);
  assert.throws(() => decryptJson(sealed, key, 'session-b:shufersal'));
  assert.throws(() => parseSessionKey('too-short'), /SMARTCART_STORE_SESSION_KEY/u);
});

test('produce sold by weight is not sent as a package count: the customer adds the weight on the site', () => {
  const weighed = { productCode: '7290000000123', productId: 'onion', productName: 'בצל יבש', packageCount: 1,
    package: { quantity: 300, unit: 'g', isWeighted: true } };
  const cart = cartWithBasket('shufersal', [{ products: [product('7290004131074', 2)] }, { products: [weighed as never] }]);
  const { lines, uncoded } = basketTransferLines(cart);
  assert.deepEqual(lines.map(line => line.productCode), ['7290004131074']);
  assert.deepEqual(uncoded.map(line => [line.name, line.weighedGrams, line.productCode]), [['בצל יבש', 300, null]]);
  assert.match(uncoded[0]!.url, /shufersal/u);
});
