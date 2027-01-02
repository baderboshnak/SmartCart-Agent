'use client';

import { AlertTriangle, ExternalLink } from 'lucide-react';
import { isStoreRetailer } from '@/lib/checkout/types';
import { count, fill, formatIls } from '@/lib/client/format';
import { useDeliveryFees } from '@/lib/client/use-delivery-fees';
import { useSupplierProducts } from '@/lib/client/use-supplier-products';
import { useMessages } from '@/lib/i18n/locale';

/** What the store's website adds to a basket: the delivery fee, and products that are out of stock now. */
export function StoreWebsiteQuote({ storeKey, productIds = [], basketIls }: {
  storeKey: string;
  /** What the basket buys, and its price. None when products are missing. */
  productIds?: string[];
  basketIls: number | null;
}) {
  const t = useMessages();
  const retailer = storeKey.split(':')[0] ?? '';
  const fees = useDeliveryFees(isStoreRetailer(retailer));
  const supplier = useSupplierProducts(productIds);

  if (!isStoreRetailer(retailer)) return null;
  const fee = fees?.[retailer];
  const missing = productIds.filter(id => supplier[id]?.offer?.stock === 'outOfStock').length;
  return (
    <div className="space-y-1.5 text-sm text-muted-foreground">
      <dl className="space-y-1.5">
        <div className="flex justify-between gap-3">
          <dt>{fee ? <a className="inline-flex items-center gap-1 hover:underline" target="_blank" rel="noopener noreferrer" href={fee.sourceUrl}>{t.publishedDelivery}<ExternalLink className="size-3" /></a> : t.publishedDelivery}</dt>
          <dd className="font-semibold">{fee?.amountIls != null ? formatIls(fee.amountIls, t.lang) : t.onlineQuotePending}</dd>
        </div>
        {basketIls !== null && fee?.amountIls != null && (
          <div className="flex justify-between gap-3 border-t border-border/70 pt-1.5 font-semibold">
            <dt>{t.estimatedWithDelivery}</dt><dd>{formatIls(basketIls + fee.amountIls, t.lang)}</dd>
          </div>
        )}
      </dl>
      {missing > 0 && (
        <p className="flex items-start gap-1.5 font-medium text-gold-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          {fill(t.onlineOutOfStockCount, { items: count(missing, t.item, t.items) })}
        </p>
      )}
    </div>
  );
}
