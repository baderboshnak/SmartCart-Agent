import { isStoreRetailer, type StoreRetailer } from '@/lib/checkout/types';
import type { DeliveryFee } from '@/lib/catalog/delivery-fees';
import type { CartView } from '@/lib/shopping/cart-view';

/** Estimate one delivery per store order using the same published fees for both options. */
export function compareSplitDelivery(split: NonNullable<CartView['split']>, stores: CartView['stores'], fees?: Record<StoreRetailer, DeliveryFee>) {
  const feeInCents = (key: string) => {
    const retailer = key.split(':')[0] ?? '';
    const amount = isStoreRetailer(retailer) ? fees?.[retailer]?.amountIls : null;
    return amount == null ? null : Math.round(amount * 100);
  };
  const splitFees = (split.storeKeys ?? []).map(feeInCents);
  const delivery = splitFees.length && splitFees.every(fee => fee !== null) ? splitFees.reduce((sum, fee) => sum + fee, 0) : null;
  const total = delivery === null ? null : Math.round(split.totalPriceIls * 100) + delivery;
  const single = stores.filter(store => store.complete && store.cheapestTotalIls !== null).map(store => {
    const deliveryFee = feeInCents(store.storeKey);
    return deliveryFee === null ? null : Math.round(store.cheapestTotalIls! * 100) + deliveryFee;
  });
  const best = single.length && single.every(candidate => candidate !== null) ? Math.min(...single) : null;
  return {
    hasSingle: single.length > 0,
    deliveryIls: delivery === null ? null : delivery / 100,
    splitTotalIls: total === null ? null : total / 100,
    singleTotalIls: best === null ? null : best / 100,
    savingsIls: best === null || total === null ? null : (best - total) / 100
  };
}
