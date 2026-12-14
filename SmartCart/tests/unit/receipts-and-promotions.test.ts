import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Basket } from '@engine/smartcart-basket-optimizer.mjs';
import { parseFixedPriceBundlePromotions, parseRamiBundlePromotions, parseShufersalBundlePromotions } from '@/lib/catalog/bundle-promotions';
import { compareBundles, lookupBasketPromotions } from '@/lib/shopping/basket-promotions';
import { compareReceipt, reviewReceiptMessage } from '@/lib/shopping/receipt-review';
import { fixtureDb } from '../evaluation/fixture-db';

const now = new Date('2026-12-03T12:00:00Z');

test('checking an existing basket compares the deal with the current regular price', async t => {
  const retailer = 'carrefour', chainId = '7290055700007', subChainId = '001', storeId = '530';
  const storeKey = `${retailer}:${chainId}:${subChainId}:${storeId}`;
  const productCode = '7290123456789', productId = `${storeKey}:${productCode}`;
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem' }).format(new Date()).replaceAll('-', '');
  const file = `PromoFull${chainId}-001-471-${day}-000000.gz`;
  t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith(`/${file}`) ? new Response(`
    <Root><ChainID>${chainId}</ChainID><SubChainID>001</SubChainID><StoreID>471</StoreID><Promotions><Promotion>
    <PromotionID>1</PromotionID><ClubID>0</ClubID><AdditionalIsCoupon>0</AdditionalIsCoupon>
    <PromotionStartDateTime>2000-01-01T00:00:00</PromotionStartDateTime><PromotionEndDateTime>2099-01-01T00:00:00</PromotionEndDateTime>
    <Groups><Group><PromotionItems><PromotionItem><ItemCode>${productCode}</ItemCode><ItemType>1</ItemType><RewardType>1</RewardType>
      <MinQty>2</MinQty><DiscountRate>20</DiscountRate><DiscountedPrice>16</DiscountedPrice><bIsWeighted>0</bIsWeighted>
    </PromotionItem></PromotionItems></Group></Groups></Promotion></Promotions></Root>`)
    : new Response(`const path = '${day}'; const files = ${JSON.stringify([{ name: file }])};`));
  const { db } = fixtureDb([{ _id: productId, retailer, chainId, subChainId, storeId, productCode,
    name: 'Fixture', package: { isWeighted: false, quantity: 1, unit: 'unit' }, pricing: { listedPriceIls: 7.5 } }]);
  const basket = { retailer, storeId, storeKey, items: [{ products: [{ productId, productCode,
    listedUnitPriceIls: 10, package: { isWeighted: false } }] }] } as Basket;
  const offer = (await lookupBasketPromotions(db, basket, new AbortController().signal))?.products.get(productId);
  assert.equal(offer?.unitPriceIls, 7.5);
  assert.equal(compareBundles('Fixture', 2, offer.unitPriceIls, offer.deals).exact.deal, undefined);
});

test('published Shufersal offers use the exact branch and latest update, and exclude club offers', () => {
  const promotion = (id: number, end: string, club = '0 - general') => `<Promotion>
    <PromotionID>${id}</PromotionID><PromotionDescription>2 for 14</PromotionDescription><ClubID>${club}</ClubID>
    <AdditionalIsCoupon>0</AdditionalIsCoupon><RedemptionLimit>0</RedemptionLimit>
    <PromotionStartDateTime>2026-12-01T00:00:00</PromotionStartDateTime><PromotionEndDateTime>${end}</PromotionEndDateTime>
    <Groups><Group><MinPurchaseAmount></MinPurchaseAmount><PromotionItems><PromotionItem>
    <ItemCode>0007290123456789</ItemCode><RewardType>10</RewardType><MinQty>2.00</MinQty>
    <DiscountedPrice>14.00</DiscountedPrice><bIsWeighted>0</bIsWeighted>
    </PromotionItem></PromotionItems></Group></Groups>
    </Promotion>`;
  const xml = (rows: string) => `<Root><ChainID>7290027600007</ChainID><SubChainID>002</SubChainID><StoreID>413</StoreID>
    <Promotions>${rows}</Promotions></Root>`;
  const end = '2026-12-05T22:00:00';
  const feed = xml(promotion(1, end) + promotion(2, end, '1 - club'));
  const store = 'shufersal:7290027600007:002:413';
  assert.deepEqual(parseShufersalBundlePromotions([feed], store, now).get('7290123456789'),
    [{ quantity: 2, totalIls: 14, limit: 0, label: '2 for 14', endsAt: end }]);
  assert.equal(parseShufersalBundlePromotions([feed, xml(promotion(1, '2026-12-03T13:59:00'))], store, now).size, 0);
  assert.throws(() => parseShufersalBundlePromotions([feed], store.replace('413', '414'), now), /another store/u);
});

test('Carrefour and Keshet accept public packs of one product and honor branch updates', () => {
  const end = '2026-12-05T22:00:00';
  const fields = (values: Record<string, string>) => Object.entries(values).map(([name, value]) => `<${name}>${value}</${name}>`).join('');
  const item = (overrides: Record<string, string> = {}) => `<PromotionItem>${fields({
    ItemCode: '0007290123456789', ItemType: '1', RewardType: '1', MinQty: '2', MaxQty: '', DiscountRate: '30.00',
    DiscountedPrice: '14.00', bIsWeighted: '0', ...overrides
  })}</PromotionItem>`;
  const promotion = (id: string, overrides: Record<string, string> = {}, items = item()) => `<Promotion>${fields({
    PromotionID: id, PromotionDescription: '2 for 14', ClubID: '0', AdditionalIsCoupon: '0', IsGiftItem: '2',
    RedemptionLimit: '', PromotionStartDateTime: '2026-12-01T00:00:00', PromotionEndDateTime: end, ...overrides
  })}<Groups><Group><MinPurchaseAmount>0.00</MinPurchaseAmount><DiscountType/>
    <PromotionItems>${items}</PromotionItems></Group></Groups></Promotion>`;
  const rows = promotion('1') + promotion('2', { ClubID: '1' }) + promotion('3', { AdditionalIsCoupon: '1' }) +
    promotion('4', { IsGiftItem: '1' }, item({ RewardType: '2' })) +
    promotion('5', {}, item({ bIsWeighted: '1' })) +
    promotion('6', {}, item({ RewardType: '10' }) + item({ RewardType: '10', ItemCode: '7290123456790' }));

  for (const branch of [['7290055700007', '001', '471'], ['7290785400000', '001', '016']]) {
    const xml = (body: string) => `<Root>${fields({ ChainID: branch[0]!, SubChainID: branch[1]!, StoreID: branch[2]! })}
      <Promotions>${body}</Promotions></Root>`;
    const feed = xml(rows);
    const offers = parseFixedPriceBundlePromotions([feed], branch, now);
    assert.deepEqual([...offers], [['7290123456789', [{ quantity: 2, totalIls: 14, limit: 1, label: '2 for 14', endsAt: end }]]]);
    const update = xml(promotion('1', { PromotionEndDateTime: '2026-12-03T13:59:00' }));
    assert.equal(parseFixedPriceBundlePromotions([feed, update], branch, now).size, 0);
    assert.throws(() => parseFixedPriceBundlePromotions([feed], [branch[0]!, branch[1]!, '530'], now), /another store/u);
  }
});

test('Rami Levy offers exclude wallet, member and expired deals', () => {
  const sale = { active: 1, type: 1, deleted_at: null, is_wallet: 0, is_club: 0, is_personal: 0, is_whole_cart: 0,
    from: '2026-12-01 00:00:00', to: '2026-12-05 23:00:00', cmt: 2, scm: 14, max_in_doc: 1, label: '2 for 14' };
  assert.deepEqual(parseRamiBundlePromotions([sale, { ...sale, is_wallet: 1 }, { ...sale, is_club: 1 },
    { ...sale, to: '2026-12-03 13:59:00' }], now), [{ quantity: 2, totalIls: 14, limit: 1, label: '2 for 14', endsAt: sale.to }]);
});

test('quantity offers show both total spending and savings per pack, and respect redemption limits', () => {
  const deal = { quantity: 2, totalIls: 14, limit: 1, label: '2 for 14' };
  const preview = compareBundles('eggs', 1, 10, [deal]);
  assert.equal(preview.exact.total, 1000);
  assert.equal(preview.option?.count, 2);
  assert.equal(preview.option?.total, 1400);
  assert.equal(preview.option!.total / preview.option!.count, 700);
  assert.equal(compareBundles('eggs', 4, 10, [deal]).exact.total, 3400);
  assert.equal(compareBundles('eggs', 1, 10, [deal], false).option, undefined);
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
