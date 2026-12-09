'use client';

import { ExternalLink, Loader2, ShoppingCart } from 'lucide-react';
import { useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { Button } from '@/components/ui/button';
import type { KeshetHandoff } from '@/lib/checkout/keshet-handoff';
import { api } from '@/lib/client/api';
import { localizedError, useMessages } from '@/lib/i18n/locale';

export function KeshetCheckout({ storeKey, revision, available, disabled }: {
  storeKey: string;
  revision: number;
  available: boolean;
  disabled: boolean;
}) {
  const t = useMessages();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<KeshetHandoff | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function prepare() {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.prepareKeshetBasket(revision, storeKey));
    } catch (cause) {
      setError(localizedError(t, cause, t.keshetHandoffError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2.5" aria-label={t.retailerNames.keshet_teamim}>
      <p className="text-xs text-muted-foreground">{t.keshetBranchPrices}</p>
      {available && !result && (
        <Button type="button" className="min-h-11 w-full" disabled={busy || disabled} onClick={() => void prepare()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}{t.keshetLoadBasket}
        </Button>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {result?.replacesExistingCart && <p className="text-xs text-gold-foreground">{t.keshetReplacesCart}</p>}
      {!!result?.addManually.length && (
        <div className="text-xs text-muted-foreground">
          <p>{t.keshetAddManually}</p>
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
      {(!available || error || (result && !result.url)) && (
        <Button asChild variant={available ? 'ghost' : 'outline'} size="sm">
          <RetailerCartLink href="https://www.keshet-teamim.co.il/"><ExternalLink />{t.keshetOpenStore}</RetailerCartLink>
        </Button>
      )}
    </section>
  );
}
