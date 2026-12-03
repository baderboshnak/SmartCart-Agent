import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRamiBundlePromotions, parseShufersalBundlePromotions } from '@/lib/catalog/bundle-promotions';
import { compareBundles } from '@/lib/shopping/basket-promotions';
import { compareReceipt, reviewReceiptMessage } from '@/lib/shopping/receipt-review';

const now = new Date('2026-12-03T12:00:00Z');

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
