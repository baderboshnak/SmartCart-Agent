'use client';

import { AlertTriangle, Check, Crown, RefreshCw, Sparkles, Split, Store, Trophy } from 'lucide-react';
import { SplitDeliveryNote } from '@/components/cart/split-delivery-note';
import { StoreWebsiteQuote } from '@/components/cart/store-website-quote';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { MixedText } from '@/components/ui/mixed-text';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill, formatIls, priceDifference } from '@/lib/client/format';
import { localizedStore, localizedStoreNote, useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

type StoreView = CartView['stores'][number];

/** "Rami Levy" -> "RL". */
function initials(storeName: string): string {
  return storeName.split(/\s+/u).filter(Boolean).slice(0, 2).map(word => word[0]!.toUpperCase()).join('') || '?';
}

/** Buying the list in several stores: one order per store. */
function SplitCard({ split, stores, busy, dimmed, onEdit }: {
  split: NonNullable<CartView['split']>; stores: CartView['stores']; busy: boolean; dimmed: string; onEdit: CartEditHandler;
}) {
  const t = useMessages();
  return (
    <li className={cn('rounded-3xl border bg-card p-5 shadow-soft', split.isSelected ? 'border-primary/40 ring-4 ring-primary/10' : 'border-dashed border-border')}>
      <div className="flex items-start gap-3">
        <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-foreground"><Split className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{t.splitBasket}</p>
          <p className="text-xs text-muted-foreground">{localizedStore(t, split.storeNames.join(' + '))}</p>
          <div className="mt-1 flex flex-wrap gap-1">
            {split.isSelected && <Badge variant="success"><Check />{t.selected}</Badge>}
          </div>
        </div>
        <div className={cn('max-w-[46%] shrink-0 text-end', dimmed)}>
          <p className="font-display text-[1.7rem] leading-none font-semibold"><Money value={split.totalPriceIls} /></p>
          <p className="text-xs text-muted-foreground">{t.catalogBasketPrice}</p>
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{t.splitSeparateOrders}</p>
      <div className={cn('mt-2', dimmed)}><SplitDeliveryNote split={split} stores={stores} /></div>
      {!split.isSelected && (
        <Button variant="outline" className="mt-3 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: 'split' })}>
          <Split />{t.useSplit}
        </Button>
      )}
    </li>
  );
}

function StoreCard({ store, cheapest, busy, dimmed, onEdit }: {
  store: StoreView;
  cheapest: number | null;
  busy: boolean;
  dimmed: string;
  onEdit: CartEditHandler;
}) {
  const t = useMessages();
  const complete = store.complete && typeof store.cheapestTotalIls === 'number';
  const total = store.cheapestTotalIls ?? 0;
  const isCheapest = complete && cheapest !== null && priceDifference(total, cheapest) === 0;
  const difference = complete && cheapest !== null ? priceDifference(total, cheapest) : 0;

  return (
    <li className={cn('rounded-3xl border bg-card p-5 shadow-soft transition', store.isSelected ? 'border-primary/40 ring-4 ring-primary/10' : 'border-border/70')}>
      <div className="flex items-start gap-3">
        <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-accent font-display text-base font-semibold text-accent-foreground">
          {initials(localizedStore(t, store.storeName))}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{localizedStore(t, store.storeName)}</p>
          <div className="mt-1 flex flex-wrap gap-1">
            {store.isSelected ? <Badge variant="success"><Check />{t.selected}</Badge>
              : store.isRecommended && <Badge variant="gold"><Crown />{t.recommended}</Badge>}
            {!store.complete && <Badge variant="warning"><AlertTriangle />{t.incomplete}</Badge>}
          </div>
        </div>
        {complete && (
          <div className={cn('max-w-[46%] shrink-0 text-end', dimmed)}>
            <p className="font-display text-[1.7rem] leading-none font-semibold"><Money value={total} /></p>
            <p className="mt-1 text-xs text-muted-foreground">{t.catalogBasketPrice}</p>
          </div>
        )}
      </div>

      {complete ? (
        <p className={cn('mt-2 flex items-center gap-1.5 text-xs font-semibold', isCheapest ? 'text-gold-foreground' : 'text-muted-foreground', dimmed)}>
          {isCheapest ? <><Trophy className="size-3.5" />{t.cheapestStore}</> : fill(t.moreThanCheapest, { amount: formatIls(difference, t.lang) })}
        </p>
      ) : (
        <ul className={cn('mt-3 space-y-1 rounded-xl bg-warning-soft p-3 text-xs text-foreground/75', dimmed)}>
          {store.missingItems.map(item => (
            <li key={`${item.itemId}-${item.product}`}><bdi className="font-semibold text-foreground"><MixedText text={item.product} /></bdi></li>
          ))}
          {store.note && <li>{localizedStoreNote(t, store.note)}</li>}
        </ul>
      )}
      <div className={dimmed}><StoreWebsiteQuote storeKey={store.storeKey} products={store.onlineProducts} /></div>
      {!store.isSelected && (
        <Button variant="outline" className="mt-3 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: store.storeKey })}>
          <Store />{t.useStore}
        </Button>
      )}
    </li>
  );
}

export function StoreComparison({ cart, busy, updating, onEdit }: { cart: CartView | null; busy: boolean; updating: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  const dimmed = cn('transition-opacity', updating && 'opacity-45');
  const stores = cart?.stores.filter(store => PRODUCTION_STORES.includes(store.storeKey)) ?? [];
  if (!cart || !stores.length) {
    const pricing = updating && Boolean(cart?.items.length);
    const needsCalculation = !pricing && (cart?.status === 'NEEDS_CALCULATION' || Boolean(cart?.stores.length));
    return (
      <div className="flex flex-col items-center gap-3 rounded-3xl border border-dashed border-border px-6 py-12 text-center">
        <span className="flex size-14 items-center justify-center rounded-full bg-accent text-accent-foreground"><Store className="size-6" /></span>
        <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">{pricing ? t.updatingPrices : needsCalculation ? t.needsCalculation : t.storesEmpty}</p>
        {needsCalculation && (
          <Button variant="outline" disabled={busy} onClick={() => void onEdit({ op: 'recalculate' })}>
            <RefreshCw aria-hidden />{t.recalculate}
          </Button>
        )}
      </div>
    );
  }
  const totals = stores.filter(store => store.complete && typeof store.cheapestTotalIls === 'number').map(store => store.cheapestTotalIls!);
  const cheapest = totals.length ? Math.min(...totals) : null;
  const split = cart.split;
  const splitKeys = split?.storeKeys ?? [];
  return (
    <div className="space-y-4">
      <ul className="space-y-3">
        {stores.map(store => (
          <StoreCard key={store.storeKey} store={store} cheapest={cheapest} busy={busy} dimmed={dimmed} onEdit={onEdit} />
        ))}
        {split && splitKeys.length >= 2 && splitKeys.every(key => PRODUCTION_STORES.includes(key)) && (
          <SplitCard split={split} stores={stores} busy={busy} dimmed={dimmed} onEdit={onEdit} />
        )}
      </ul>
      {cart.selectedStoreKey && (
        <Button variant="ghost" className="w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: null })}>
          <Sparkles />{t.showRecommendation}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">{t.onlineCheckoutNote}</p>
    </div>
  );
}
