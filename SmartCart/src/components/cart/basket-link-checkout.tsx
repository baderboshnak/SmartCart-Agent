'use client';

import { ExternalLink, Loader2, ShoppingCart } from 'lucide-react';
import { useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { Button } from '@/components/ui/button';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { api } from '@/lib/client/api';
import { fill } from '@/lib/client/format';
import { localizedError, useMessages } from '@/lib/i18n/locale';

export function BasketLinkCheckout({ storeKey, store, revision, storefront, available, disabled }: {
  storeKey: string;
  store: string;
  revision: number;
  storefront: string;
  available: boolean;
  disabled: boolean;
}) {
  const t = useMessages();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WizStoreHandoff | null>(null);
  const [error, setError] = useState<string | null>(null);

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
      <p className="text-xs text-muted-foreground">{t.basketLinkBranchPrices}</p>
      {available && !result && (
        <Button type="button" className="min-h-11 w-full" disabled={busy || disabled} onClick={() => void prepare()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}{fill(t.basketLinkLoad, { store })}
        </Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {result?.replacesExistingCart && <p className="text-xs text-gold-foreground">{t.basketLinkReplacesCart}</p>}
      {!!result?.addManually.length && (
        <div className="text-xs text-muted-foreground">
          <p>{t.basketLinkAddManually}</p>
          <ul className="list-disc ps-5">{result.addManually.map(item => <li key={item}><bdi>{item}</bdi></li>)}</ul>
        </div>
      )}
      {result?.url && (
        <Button asChild className="min-h-11 w-full">
          <RetailerCartLink href={disabled ? undefined : result.url} aria-disabled={disabled}>
            <ExternalLink />{t.checkoutContinueToStore}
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
