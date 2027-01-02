import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Basket } from '@engine/smartcart-basket-optimizer.mjs';
import { dealsForProduct, parsePublishedSales } from '@/lib/catalog/published-sales';
import { parseRamiLevyDeals } from '@/lib/catalog/store-deals';
import { compareBundles, lookupBasketPromotions } from '@/lib/shopping/basket-promotions';
import { compareReceipt, reviewReceiptMessage } from '@/lib/shopping/receipt-review';
import { fixtureDb } from '../evaluation/fixture-db';

const now = new Date('2026-12-03T12:00:00Z');
const end = '2026-12-05T22:00:00';
const CODE = '7290123456789';

test('a basket is compared with the saved deals that still run, at the current price', async () => {
  const [retailer, chainId, subChainId, storeId] = ['carrefour', '7290055700007', '001', '530'] as const;
  const storeKey = `${retailer}:${chainId}:${subChainId}:${storeId}`, productId = `${storeKey}:${CODE}`;
  const deal = { quantity: 2, totalIls: 14, limit: 0, label: '2 for 14' };
  const { db } = fixtureDb([{ _id: productId, retailer, chainId, subChainId, storeId, productCode: CODE,
    name: 'Fixture', package: { isWeighted: false, quantity: 1, unit: 'unit' }, pricing: { listedPriceIls: 7.5 },
    deals: [{ ...deal, endsAt: '2099-01-01T00:00:00' }, { ...deal, totalIls: 9, endsAt: '2020-01-01T00:00:00' }] }]);
  const basket = { retailer, storeId, storeKey, items: [{ products: [{ productId, productCode: CODE,
    listedUnitPriceIls: 10, package: { isWeighted: false } }] }] } as Basket;
  const offer = (await lookupBasketPromotions(db, basket, new AbortController().signal))!.products.get(productId)!;
  assert.deepEqual(offer.pricing, { listedPriceIls: 7.5 });
  assert.deepEqual(offer.deals.map(({ totalIls }) => totalIls), [14]);
  assert.equal(compareBundles('Fixture', 2, offer.pricing, offer.deals).exact.total, 1400);
});

const fields = (values: Record<string, string>) => Object.entries(values).map(([name, value]) => `<${name}>${value}</${name}>`).join('');
const saleItem = (values: Record<string, string> = {}) => `<PromotionItem>${fields({
  ItemCode: `000${CODE}`, ItemType: '1', RewardType: '1', MinQty: '2.00', MaxQty: '', DiscountRate: '30.00', DiscountedPrice: '14.00', bIsWeighted: '0', ...values
})}</PromotionItem>`;
const sale = (id: string, values: Record<string, string> = {}, items = saleItem(), group = '<MinPurchaseAmount>0.00</MinPurchaseAmount>') => `<Promotion>${fields({
  PromotionID: id, PromotionDescription: '2 ב14', ClubID: '0', AdditionalIsCoupon: '0', RedemptionLimit: '',
  PromotionStartDateTime: '2026-12-01T00:00:00', PromotionEndDateTime: end, ...values
})}<Groups><Group>${group}<PromotionItems>${items}</PromotionItems></Group></Groups></Promotion>`;
const saleList = ([chain, subchain, store]: readonly string[], ...sales: string[]) =>
  `<Root>${fields({ ChainID: chain!, SubChainID: subchain!, StoreID: store! })}<Promotions>${sales.join('')}</Promotions></Root>`;
const SHUFERSAL = ['7290027600007', '002', '413'] as const;
const shufersal = `shufersal:${SHUFERSAL.join(':')}`;
const read = async (...sales: string[]) => (await parsePublishedSales([saleList(SHUFERSAL, ...sales)], shufersal, now)).get(CODE) ?? [];

test('sale lists keep what every customer gets, and later files replace earlier ones', async () => {
  assert.deepEqual(await read(sale('1')), [{ quantity: 2, totalIls: 14, limit: 0, label: '2 ב14', startsAt: '2026-12-01T00:00:00', endsAt: end,
    weighted: false, discountRate: 30 }]);
  // Members, coupons, some days or hours only, two groups, a minimum basket, or a condition that only the text names.
  for (const left of [
    sale('2', { ClubID: '1 - club' }), sale('2', { AdditionalIsCoupon: '1' }), sale('2', { PromotionDays: '5' }), sale('2', { AdditionalMinBasketAmount: '100' }),
    sale('2', { PromotionStartHour: '16:00:00', PromotionEndHour: '20:00:00' }), sale('2', { PromotionDescription: 'השני בחצי מחיר' }),
    sale('2', { PromotionDescription: '2 ב14 לחברי מועדון' }), sale('2', {}, saleItem(), '<MinPurchaseAmount>50</MinPurchaseAmount>'),
    sale('2').replace('</Group>', '</Group><Group></Group>'), sale('2', { PromotionEndDateTime: '2026-12-03T13:59:00' }),
    sale('2', { PromotionStartDateTime: '2026-12-09T00:00:00' }), sale('2', {}, saleItem({ RewardType: '9' })), sale('2', {}, saleItem({ DiscountedPrice: '0' }))
  ]) assert.deepEqual(await read(left), [], left.slice(0, 300));
  // A sale until "3 December 00:00" still runs on 3 December, and one that starts tomorrow waits beside it.
  assert.equal((await read(sale('3', { PromotionEndDateTime: '2026-12-03T00:00:00' })))[0]?.endsAt, '2026-12-03T23:59:59');
  assert.equal((await read(sale('3', { PromotionStartDateTime: '2026-12-04T00:00:00' }))).length, 1);

  const full = saleList(SHUFERSAL, sale('1'), sale('4', {}, saleItem({ ItemCode: '7290123456796' })));
  const update = saleList(SHUFERSAL, sale('1', { PromotionEndDateTime: '2026-12-03T13:59:00' }));
  assert.deepEqual([...(await parsePublishedSales([full, update], shufersal, now)).keys()], ['7290123456796']);
  await assert.rejects(parsePublishedSales([full], shufersal.replace('413', '414'), now), /another branch/u);
  // The Carrefour Group writes other store numbers inside its sale lists than inside its price lists.
  for (const store of ['530', '471']) {
    assert.equal((await parsePublishedSales([saleList(['7290055700007', '001', store], sale('1'))], 'carrefour:7290055700007:001:530', now)).size, 1);
  }
});

test('the number of times a sale counts comes from its field, its text, or its largest amount', async () => {
  const limit = async (values: Record<string, string>, item?: Record<string, string>) => (await read(sale('1', values, saleItem(item))))[0]?.limit;
  assert.equal(await limit({}), 0);
  assert.equal(await limit({ RedemptionLimit: '3' }), 3);
  assert.equal(await limit({ PromotionDescription: '2 ב14 מוגבל ל2 מימושים' }), 2);
  assert.equal(await limit({ PromotionDescription: '2 ב14 מוגבל' }), 1);
  assert.equal(await limit({}, { MaxQty: '6' }), 3);
  // By weight, 10 grams or a kilogram both mean "every kilogram"; "from two kilograms" is not a price per kilogram.
  const weighed = (MinQty: string) => read(sale('1', {}, saleItem({ MinQty, bIsWeighted: '1' })));
  assert.deepEqual((await weighed('0.01')).map(({ quantity, weighted }) => [quantity, weighted]), [[1, true]]);
  assert.deepEqual(await weighed('2'), []);
});

test('a product keeps only sales that can be true for its price', () => {
  const deal = (quantity: number, totalIls: number, label = '', discountRate?: number) =>
    ({ quantity, totalIls, limit: 0, label, weighted: false, ...(discountRate ? { discountRate } : {}) });
  const kept = (deals: Parameters<typeof dealsForProduct>[0], price = 10, weighted = false) => dealsForProduct(deals, price, weighted).map(({ quantity, totalIls }) => [quantity, totalIls]);
  assert.deepEqual(kept([deal(2, 14), deal(1, 8), deal(3, 30)]), [[1, 8], [2, 14]], 'three packs at the regular price are no sale');
  assert.deepEqual(kept([deal(1, 3)]), [], 'a third of the price needs a word for it');
  assert.deepEqual(kept([deal(1, 3, 'ב3 בלבד')]), [[1, 3]]);
  assert.deepEqual(kept([deal(1, 3, '', 70)]), [[1, 3]]);
  assert.deepEqual(kept([deal(2, 129.9), deal(3, 99.9)], 79.9), [[2, 129.9]], 'three packs never cost less than two');
  assert.deepEqual(kept([deal(1, 8)], 10, true), [], 'a sale on packs is not one on kilograms');
});

test('Rami Levy offers exclude wallet, member and expired deals', () => {
  const sale = { active: 1, type: 1, deleted_at: null, is_wallet: 0, is_club: 0, is_personal: 0, is_whole_cart: 0,
    from: '2026-12-01 00:00:00', to: '2026-12-05 23:00:00', cmt: 2, scm: 14, max_in_doc: 1, label: '2 for 14' };
  assert.deepEqual(parseRamiLevyDeals([sale, { ...sale, is_wallet: 1 }, { ...sale, is_club: 1 },
    { ...sale, to: '2026-12-03 13:59:00' }, { ...sale, cmt: 1, scm: 8 }], now),
  [{ quantity: 2, totalIls: 14, limit: 1, label: '2 for 14', endsAt: '2026-12-05T23:00:00' },
    { quantity: 1, totalIls: 8, limit: 1, label: '2 for 14', endsAt: '2026-12-05T23:00:00' }]);
});

test('quantity offers show both total spending and savings per pack, and respect redemption limits', () => {
  const deal = { quantity: 2, totalIls: 14, limit: 1, label: '2 for 14' };
  const preview = compareBundles('eggs', 1, { listedPriceIls: 10 }, [deal]);
  assert.equal(preview.exact.total, 1000);
  assert.equal(preview.option?.count, 2);
  assert.equal(preview.option?.total, 1400);
  assert.equal(preview.option!.total / preview.option!.count, 700);
  assert.equal(compareBundles('eggs', 4, { listedPriceIls: 10 }, [deal]).exact.total, 3400);
  assert.equal(compareBundles('eggs', 1, { listedPriceIls: 10 }, [deal], false).option, undefined);
});

test('receipt math reconciles a separately printed discount and declines mismatched amounts', () => {
  const order = { orderNumber: '42', lines: [{ name: 'Coffee', barcode: '00128712', quantity: 2,
    promotion: { label: '2 for 20', quantity: 2, totalIls: 20 } }] };
  const receipt = { orderNumber: '42', lines: [{ name: 'Coffee pack', barcode: '128712', quantity: 2, unitPriceIls: 13.9 }] };
  assert.equal(compareReceipt(order, receipt)?.compared[0]?.difference, 780);
  assert.equal(compareReceipt(order, { ...receipt, orderNumber: '43' }), null);
  assert.equal(compareReceipt(order, { ...receipt, lines: [{ ...receipt.lines[0]!, quantity: 1 }] })?.compared.length, 0);
  const result = reviewReceiptMessage({ order, receipt: { ...receipt, lines: [{ ...receipt.lines[0]!, discountIls: 7.8 }] } }, 'en');
  assert.deepEqual(result, { answer: '**Order and receipt comparison**\n\nThe amounts matched on the comparable lines.' });
});
