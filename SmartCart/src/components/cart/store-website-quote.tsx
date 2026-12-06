'use client';

import { AlertTriangle, ExternalLink } from 'lucide-react';
import { isStoreRetailer } from '@/lib/checkout/types';
import { count, fill, formatIls } from '@/lib/client/format';
import { useDeliveryFees } from '@/lib/client/use-delivery-fees';
import { useSupplierProducts } from '@/lib/client/use-supplier-products';
import { useMessages } from '@/lib/i18n/locale';
import type { OnlineQuoteProduct } from '@/lib/shopping/cart-view';

export function StoreWebsiteQuote({ storeKey, products = [] }: { storeKey: string; products?: OnlineQuoteProduct[] }) {
  const t = useMessages();
  const retailer = storeKey.split(':')[0] ?? '';
  const fees = useDeliveryFees(isStoreRetailer(retailer));
  const supplier = useSupplierProducts(products.map(product => product.productId));

  if (!isStoreRetailer(retailer)) return null;
  const fee = fees?.[retailer];
  const availability = products.map(product => ({ product, offer: supplier[product.productId]?.offer }));
  const missing = availability.filter(({ offer }) => offer?.stock === 'outOfStock').length;
  const itemTotal = availability.length && availability.every(({ product, offer }) =>
    !product.isWeighted && offer?.stock === 'inStock' && offer.priceIls !== null)
    ? availability.reduce((total, { product, offer }) => total + Math.round(offer!.priceIls! * 100) * product.packageCount, 0) / 100
    : null;
  return (
    <div className="mt-3 space-y-1.5 rounded-xl bg-surface px-3 py-2.5 text-xs">
      <dl className="space-y-1.5">
        {products.length > 0 && (
          <div className="flex justify-between gap-3"><dt>{t.onlineItemsPrice}</dt><dd className="font-semibold">{itemTotal !== null ? formatIls(itemTotal, t.lang) : t.onlineQuotePending}</dd></div>
        )}
        <div className="flex justify-between gap-3">
          <dt>{fee ? <a className="inline-flex items-center gap-1 hover:underline" target="_blank" rel="noopener noreferrer" href={fee.sourceUrl}>{t.publishedDelivery}<ExternalLink className="size-3" /></a> : t.publishedDelivery}</dt>
          <dd className="font-semibold">{fee?.amountIls != null ? formatIls(fee.amountIls, t.lang) : t.onlineQuotePending}</dd>
        </div>
        {itemTotal !== null && fee?.amountIls != null && (
          <div className="flex justify-between gap-3 border-t border-border/70 pt-1.5 font-semibold">
            <dt>{t.estimatedWithDelivery}</dt><dd>{formatIls(itemTotal + fee.amountIls, t.lang)}</dd>
          </div>
        )}
      </dl>
      {missing > 0 && (
        <p className="flex items-start gap-1.5 font-medium text-gold-foreground">
          <AlertTriangle className="size-3.5 shrink-0" />
          {fill(t.onlineOutOfStockCount, { items: count(missing, t.item, t.items) })}
        </p>
      )}
    </div>
  );
}
