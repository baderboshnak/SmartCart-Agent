'use client';

import { ExternalLink, Loader2, ShoppingCart, Truck } from 'lucide-react';
import { useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { api, type CartEditHandler, type CartView } from '@/lib/client/api';
import { useCheckoutConfirmation } from '@/lib/client/checkout-sync';
import { fill } from '@/lib/client/format';
import { localizedError, useMessages } from '@/lib/i18n/locale';

export function BasketLinkCheckout({ storeKey, store, revision, editUrl, available, reviewList, reviewStockAtRetailer, disabled, lines, cartItems, onEdit, onAsk }: {
  storeKey: string;
  store: string;
  revision: number;
  editUrl: string;
  available: boolean;
  reviewList?: boolean;
  reviewStockAtRetailer?: true;
  disabled: boolean;
  lines: NonNullable<CartView['basket']>['lines'];
  cartItems: CartView['items'];
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WizStoreHandoff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fresh = useCheckoutConfirmation(result?.validUntil);
  const showUrl = available && result?.url && (!result.validUntil || fresh) ? result.url : null;
  const isRamiLevy = storeKey.startsWith('rami_levy:');
  const omitted = result?.addManually ?? [];
  const stockIssues = result?.stockIssues ?? [];
  const isPartial = stockIssues.length > 0 || omitted.length > 0;
  const canRecoverRamiCart = isRamiLevy && Boolean(result?.url);
  const affectedItems = new Set(stockIssues.map(issue => issue.itemId));
  const omittedLines = lines.filter(line => affectedItems.has(line.itemId) || line.products.some(product => omitted.some(item =>
    item.includes(product.name) || item.includes(product.productId.split(':').at(-1) ?? product.name))));
  const substituteLines = omittedLines.length ? omittedLines : lines;

  async function prepare() {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.prepareBasketLink(revision, storeKey, reviewStockAtRetailer));
    } catch (cause) {
      setError(localizedError(t, cause, t.basketLinkError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2.5" aria-label={store}>
      <p className="text-xs text-muted-foreground">
        {!available ? t.checkoutStockUnconfirmed : isRamiLevy ? t.ramiLevySetupHelp :
          reviewList ? t.basketLinkReviewHelp : reviewStockAtRetailer ? t.basketLinkRetailerStockHelp : t.basketLinkBranchPrices}
      </p>
      {available && isRamiLevy && !canRecoverRamiCart && (
        <Button asChild size="sm" variant="outline">
          <RetailerCartLink href={editUrl}><Truck />{t.ramiLevySetupDelivery}</RetailerCartLink>
        </Button>
      )}
      {available && !showUrl && (
        <Button type="button" className="min-h-11 w-full" disabled={busy || disabled} onClick={() => void prepare()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}
          {result ? t.checkoutRetry : fill(reviewList ? t.basketLinkPrepareList :
            reviewStockAtRetailer ? t.basketLinkPrepareReview : t.basketLinkLoad, { store })}
        </Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {showUrl && result?.replacesExistingCart && <p className="text-xs text-gold-foreground">{t.basketLinkReplacesCart}</p>}
      {isPartial && (
        <div className="text-xs text-muted-foreground">
          {!!stockIssues.length && (
            <ul className="list-disc ps-5">
              {stockIssues.map((issue, index) => <li key={`${issue.itemId}:${issue.product}:${index}`}>
                <bdi>{issue.product}</bdi> · {issue.status === 'outOfStock' ? t.onlineOutOfStock :
                  t.checkoutQuantityUnavailable}
              </li>)}
            </ul>
          )}
          {!!result?.addManually.length && (
            <>
              <p>{t.basketLinkAddManually}</p>
              <ul className="list-disc ps-5">{result.addManually.map(item => <li key={item}><bdi>{item}</bdi></li>)}</ul>
            </>
          )}
        </div>
      )}
      {showUrl && (
        <Button asChild className="min-h-11 w-full">
          <RetailerCartLink href={disabled ? undefined : showUrl} aria-disabled={disabled} onClick={event => {
            if (result?.validUntil && result.validUntil <= Date.now()) {
              event.preventDefault();
              void prepare();
            }
          }}>
            <ExternalLink />{fill(isPartial ? t.basketLinkOpenPartial :
              isRamiLevy ? t.ramiLevyImportBasket : reviewList ? t.basketLinkOpenList :
              reviewStockAtRetailer ? t.basketLinkOpenReview : t.checkoutOpenCart, { store })}
          </RetailerCartLink>
        </Button>
      )}
      {(!isRamiLevy || canRecoverRamiCart || !available) && (
        <div className="space-y-1.5">
          <Button asChild size="sm" variant="outline">
            <RetailerCartLink href={editUrl}><ExternalLink />{isRamiLevy ? t.ramiLevyEditCart : fill(t.basketLinkEditCart, { store })}</RetailerCartLink>
          </Button>
          <p className="text-xs text-muted-foreground">{isRamiLevy ? t.ramiLevyEditCartHelp : t.basketLinkEditCartHelp}</p>
        </div>
      )}
      {showUrl && (
        <p className="text-xs text-muted-foreground">
          {t.basketLinkSource}{' '}<RetailerCartLink href="https://wizstore.co.il/" className="underline">WizStore</RetailerCartLink>
        </p>
      )}
      {(isPartial || canRecoverRamiCart) && (
        <div className="space-y-2 text-xs text-muted-foreground">
          {canRecoverRamiCart && <p>{t.ramiLevyEmptyCartHelp}</p>}
          <StoreSubstitutes storeKey={storeKey} revision={revision} busy={disabled || busy} cartItems={cartItems}
            onEdit={onEdit} onAsk={onAsk} onlineOnly={reviewList} items={substituteLines.map(line => ({
              itemId: line.itemId, product: line.product, reason: t.itemUnavailable
            }))} />
        </div>
      )}
    </section>
  );
}
