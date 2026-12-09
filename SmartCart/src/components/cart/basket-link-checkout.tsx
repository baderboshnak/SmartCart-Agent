'use client';

import { ExternalLink, Loader2, ShoppingCart } from 'lucide-react';
import { useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { api, type CartEditHandler, type CartView } from '@/lib/client/api';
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
  const [result, setResult] = useState<WizStoreHandoff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unavailable = result?.outOfStock ?? [];
  const omitted = [...(result?.addManually ?? []), ...unavailable];
  const omittedLines = lines.filter(line => line.products.some(product => omitted.some(item =>
    item.includes(product.name) || item.includes(product.productId.split(':').at(-1) ?? product.name))));

  async function prepare() {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.prepareBasketLink(revision, storeKey));
    } catch (cause) {
      setError(localizedError(t, cause, t.basketLinkError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2.5" aria-label={store}>
      <p className="text-xs text-muted-foreground">
        {reviewList ? t.basketLinkReviewHelp : available ? t.basketLinkBranchPrices : t.checkoutStockUnconfirmed}
      </p>
      {available && !result && (
        <Button type="button" className="min-h-11 w-full" disabled={busy || disabled} onClick={() => void prepare()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}{fill(reviewList ? t.basketLinkPrepareList : t.basketLinkLoad, { store })}
        </Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {result?.replacesExistingCart && <p className="text-xs text-gold-foreground">{t.basketLinkReplacesCart}</p>}
      {!!omitted.length && (
        <div className="text-xs text-muted-foreground">
          {!!unavailable.length && (
            <>
              <p>{t.basketLinkOutOfStock}</p>
              <ul className="list-disc ps-5">{unavailable.map(item => <li key={item}><bdi>{item}</bdi></li>)}</ul>
            </>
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
      {result?.url && (
        <Button asChild className="min-h-11 w-full">
          <RetailerCartLink href={disabled ? undefined : result.url} aria-disabled={disabled}>
            <ExternalLink />{reviewList ? fill(t.basketLinkOpenList, { store }) : t.checkoutContinueToStore}
          </RetailerCartLink>
        </Button>
      )}
      {result && (
        <p className="text-xs text-muted-foreground">
          {t.basketLinkSource}{' '}<RetailerCartLink href="https://wizstore.co.il/" className="underline">WizStore</RetailerCartLink>
        </p>
      )}
      {(!available || error || (result && !result.url)) && (
        <Button asChild variant={available ? 'ghost' : 'outline'} size="sm">
          <RetailerCartLink href={storefront}><ExternalLink />{fill(t.basketLinkOpenStore, { store })}</RetailerCartLink>
        </Button>
      )}
    </section>
  );
}
