'use client';

import { ExternalLink, Loader2, ShoppingCart } from 'lucide-react';
import { useContext, useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { api, ApiError, type CartEditHandler, type CartView } from '@/lib/client/api';
import { CheckoutSyncContext, useCheckoutConfirmation } from '@/lib/client/checkout-sync';
import { fill } from '@/lib/client/format';
import { localizedError, useMessages } from '@/lib/i18n/locale';

export function BasketLinkCheckout({ storeKey, store, revision, storefront, available, reviewList, disabled, lines, cartItems, onEdit, onAsk }: {
  storeKey: string;
  store: string;
  revision: number;
  storefront: string;
  available: boolean;
  reviewList?: boolean;
  disabled: boolean;
  lines: NonNullable<CartView['basket']>['lines'];
  cartItems: CartView['items'];
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<{ account: string | undefined; result: WizStoreHandoff } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const checkout = useContext(CheckoutSyncContext);
  const connection = checkout?.status?.connections.find(entry => entry.retailer === 'shufersal' && entry.connected);
  const account = reviewList ? connection?.connectedAt ?? undefined : undefined;
  const result = receipt?.account === account ? receipt?.result : undefined;
  const canPrepare = available && (!reviewList || Boolean(connection));
  const fresh = useCheckoutConfirmation(result?.validUntil);
  const showUrl = canPrepare && result?.url && (!reviewList || fresh) ? result.url : null;
  const omitted = result?.addManually ?? [];
  const stockIssues = result?.stockIssues ?? [];
  const affectedItems = new Set(stockIssues.map(issue => issue.itemId));
  const omittedLines = lines.filter(line => affectedItems.has(line.itemId) || line.products.some(product => omitted.some(item =>
    item.includes(product.name) || item.includes(product.productId.split(':').at(-1) ?? product.name))));

  async function prepare() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.prepareBasketLink(revision, storeKey);
      setReceipt({ account, result });
    } catch (cause) {
      setError(localizedError(t, cause, t.basketLinkError));
      if (cause instanceof ApiError && cause.code === 'STORE_NOT_LOGGED_IN') void checkout?.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2.5" aria-label={store}>
      <p className="text-xs text-muted-foreground">
        {reviewList ? connection ? t.basketLinkReviewHelp : t.checkoutStockConnect : available ? t.basketLinkBranchPrices : t.checkoutStockUnconfirmed}
      </p>
      {canPrepare && !showUrl && (
        <Button type="button" className="min-h-11 w-full" disabled={busy || disabled} onClick={() => void prepare()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}
          {result ? t.checkoutRetry : fill(reviewList ? t.basketLinkPrepareList : t.basketLinkLoad, { store })}
        </Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {result?.replacesExistingCart && <p className="text-xs text-gold-foreground">{t.basketLinkReplacesCart}</p>}
      {(stockIssues.length > 0 || omitted.length > 0) && (
        <div className="text-xs text-muted-foreground">
          {!!stockIssues.length && (
            <ul className="list-disc ps-5">
              {stockIssues.map((issue, index) => <li key={`${issue.itemId}:${issue.product}:${index}`}>
                <bdi>{issue.product}</bdi> · {issue.status === 'outOfStock' ? t.onlineOutOfStock :
                  issue.status === 'quantityUnavailable' ? t.checkoutQuantityUnavailable : t.checkoutStockUnconfirmed}
              </li>)}
            </ul>
          )}
          {!!result?.addManually.length && (
            <>
              <p>{t.basketLinkAddManually}</p>
              <ul className="list-disc ps-5">{result.addManually.map(item => <li key={item}><bdi>{item}</bdi></li>)}</ul>
            </>
          )}
          <StoreSubstitutes storeKey={storeKey} revision={revision} busy={disabled} cartItems={cartItems}
            onEdit={onEdit} onAsk={onAsk} onlineOnly={reviewList} items={(omittedLines.length ? omittedLines : lines).map(line => ({
              itemId: line.itemId, product: line.product, reason: t.itemUnavailable
            }))} />
        </div>
      )}
      {showUrl && (
        <Button asChild className="min-h-11 w-full">
          <RetailerCartLink href={disabled ? undefined : showUrl} aria-disabled={disabled} onClick={event => {
            if (reviewList && (result?.validUntil ?? 0) <= Date.now()) {
              event.preventDefault();
              void prepare();
            }
          }}>
            <ExternalLink />{reviewList ? fill(t.basketLinkOpenList, { store }) : t.checkoutContinueToStore}
          </RetailerCartLink>
        </Button>
      )}
      {showUrl && (
        <p className="text-xs text-muted-foreground">
          {t.basketLinkSource}{' '}<RetailerCartLink href="https://wizstore.co.il/" className="underline">WizStore</RetailerCartLink>
        </p>
      )}
      {!reviewList && (!available || error || (result && !result.url)) && (
        <Button asChild variant={available ? 'ghost' : 'outline'} size="sm">
          <RetailerCartLink href={storefront}><ExternalLink />{fill(t.basketLinkOpenStore, { store })}</RetailerCartLink>
        </Button>
      )}
    </section>
  );
}
