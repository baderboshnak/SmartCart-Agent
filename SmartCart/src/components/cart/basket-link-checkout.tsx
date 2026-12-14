'use client';

import { ExternalLink, Loader2, ShoppingCart } from 'lucide-react';
import { useState, useSyncExternalStore, type MouseEvent } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { api, type CartEditHandler, type CartView } from '@/lib/client/api';
import { useCheckoutConfirmation } from '@/lib/client/checkout-sync';
import { fill } from '@/lib/client/format';
import { localizedError, useMessages } from '@/lib/i18n/locale';

const basketLinkOpenedEvent = 'smartcart:basket-link-opened';
const openedInMemory = new Map<string, string>();

function subscribeToBasketLinks(onChange: () => void) {
  window.addEventListener(basketLinkOpenedEvent, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(basketLinkOpenedEvent, onChange);
    window.removeEventListener('storage', onChange);
  };
}

function lastBasketLinkOpen(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return openedInMemory.get(key) ?? null;
  }
}

export function BasketLinkCheckout({ storeKey, store, revision, available, reviewList, reviewStockAtRetailer, disabled, lines, cartItems, onEdit, onAsk }: {
  storeKey: string;
  store: string;
  revision: number;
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
  const [preparedAfter, setPreparedAfter] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const retailer = storeKey.split(':')[0];
  const isRamiLevy = retailer === 'rami_levy';
  // One retailer cart can be shared by several branches and successive SmartCart baskets.
  const historyKey = `smartcart:basket-link-opened:${retailer}`;
  const lastOpen = useSyncExternalStore(subscribeToBasketLinks, () => lastBasketLinkOpen(historyKey), () => null);
  const fresh = useCheckoutConfirmation(result?.validUntil);
  if (!available) return null;

  const openedBefore = !isRamiLevy && Boolean(lastOpen);
  const superseded = Boolean(result && !result.replacesExistingCart && preparedAfter !== lastOpen);
  const showUrl = !superseded && result?.url && (!result.validUntil || fresh) ? result.url : null;
  const omitted = result?.addManually ?? [];
  const stockIssues = result?.stockIssues ?? [];
  const isPartial = stockIssues.length > 0 || omitted.length > 0;
  const canRecoverRamiCart = isRamiLevy && Boolean(result?.url);
  const affectedItems = new Set(stockIssues.map(issue => issue.itemId));
  const omittedLines = lines.filter(line => affectedItems.has(line.itemId) || line.products.some(product => omitted.some(item =>
    item.includes(product.name) || item.includes(product.productId.split(':').at(-1) ?? product.name))));
  const substituteLines = omittedLines.length ? omittedLines : lines;

  async function prepare() {
    const previousOpen = lastBasketLinkOpen(historyKey);
    setBusy(true);
    setError(null);
    try {
      const handoff = await api.prepareBasketLink(revision, storeKey, reviewStockAtRetailer);
      setPreparedAfter(previousOpen);
      setResult(handoff);
    } catch (cause) {
      setError(localizedError(t, cause, t.basketLinkError));
    } finally {
      setBusy(false);
    }
  }

  function openBasket(event: MouseEvent<HTMLAnchorElement>) {
    if (disabled || (!result?.replacesExistingCart && preparedAfter !== lastBasketLinkOpen(historyKey))) {
      event.preventDefault();
      return;
    }
    if (result?.validUntil && result.validUntil <= Date.now()) {
      event.preventDefault();
      void prepare();
      return;
    }
    if (result?.replacesExistingCart) return;
    const opened = window.crypto.randomUUID();
    try {
      window.localStorage.setItem(historyKey, opened);
    } catch {
      openedInMemory.set(historyKey, opened);
    }
    window.dispatchEvent(new Event(basketLinkOpenedEvent));
  }

  const transferHelp = isRamiLevy && !canRecoverRamiCart ? fill(t.ramiLevySetupHelp, { carts: t.retailerCarts }) :
    reviewList ? t.basketLinkReviewHelp : reviewStockAtRetailer ? t.basketLinkRetailerStockHelp : null;

  return (
    <section className="space-y-2.5" aria-label={store}>
      {transferHelp && (!openedBefore || showUrl) && (
        <p className="text-xs text-muted-foreground">{transferHelp}</p>
      )}
      {!showUrl && (
        <Button type="button" className="min-h-11 w-full" variant={openedBefore ? 'outline' : 'default'}
          disabled={busy || disabled} onClick={() => void prepare()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}
          {result && !superseded ? t.checkoutRetry : fill(openedBefore ? t.basketLinkPrepareAnother : reviewList ? t.basketLinkPrepareList :
            reviewStockAtRetailer ? t.basketLinkPrepareReview : t.basketLinkLoad, { store })}
        </Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {showUrl && <p className="text-xs text-gold-foreground">{result?.replacesExistingCart ? t.basketLinkReplacesCart : t.basketLinkAddsItems}</p>}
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
        <Button asChild className="min-h-11 w-full" variant={openedBefore ? 'outline' : 'default'}>
          <RetailerCartLink href={disabled ? undefined : showUrl} aria-disabled={disabled}
            onClick={openBasket} onAuxClick={event => { if (event.button === 1) openBasket(event); }}>
            <ExternalLink />{fill(result?.replacesExistingCart ? t.basketLinkReplaceCart : isPartial ? t.basketLinkOpenPartial :
              reviewList ? t.basketLinkOpenList :
              reviewStockAtRetailer ? t.basketLinkOpenReview : t.checkoutOpenCart, { store })}
          </RetailerCartLink>
        </Button>
      )}
      {result?.url && (showUrl || superseded) && (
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
