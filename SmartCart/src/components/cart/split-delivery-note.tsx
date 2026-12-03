'use client';

import { fill, formatIls } from '@/lib/client/format';
import { useDeliveryFees } from '@/lib/client/use-delivery-fees';
import { useMessages } from '@/lib/i18n/locale';
import type { CartView } from '@/lib/shopping/cart-view';
import { compareSplitDelivery } from '@/lib/shopping/split-delivery';

export function SplitDeliveryNote({ split, stores }: { split: NonNullable<CartView['split']>; stores: CartView['stores'] }) {
  const t = useMessages();
  const fees = useDeliveryFees();
  const quote = compareSplitDelivery(split, stores, fees);
  const price = (amount: number) => formatIls(amount, t.lang);
  const savings = quote.savingsIls;
  return (
    <div className="space-y-1 text-xs leading-relaxed">
      {quote.splitTotalIls !== null && quote.deliveryIls !== null
        ? <p>{fill(t.splitDeliveryEstimate, { total: price(quote.splitTotalIls), fees: price(quote.deliveryIls) })}</p>
        : <p>{t.splitDeliveryUnknown}</p>}
      {quote.singleTotalIls !== null && <p>{fill(t.splitSingleEstimate, { total: price(quote.singleTotalIls) })}</p>}
      {savings !== null && (
        <p className="font-semibold">
          {savings === 0 ? t.splitDeliverySame : fill(savings > 0 ? t.splitDeliverySaves : t.splitDeliveryCostsMore, { amount: price(Math.abs(savings)) })}
        </p>
      )}
      {!quote.hasSingle && <p>{t.splitDeliveryNoSingle}</p>}
      {quote.hasSingle && quote.splitTotalIls !== null && quote.singleTotalIls === null && <p>{t.splitDeliveryUnknown}</p>}
    </div>
  );
}
