'use client';

import { AlertTriangle, CheckCircle2, Crown, Loader2, RefreshCw, Sparkles, Split, Store, Trophy } from 'lucide-react';
import { SplitDeliveryNote } from '@/components/cart/split-delivery-note';
import { StoreWebsiteQuote } from '@/components/cart/store-website-quote';
import { PricesUpdated } from '@/components/stores/prices-updated';
import { ComparedStores } from '@/components/stores/store-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { MixedText } from '@/components/ui/mixed-text';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { count, fill, formatExtraIls, formatIls, listOf, priceDifference } from '@/lib/client/format';
import { localizedStore, localizedStoreNote, useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

type StoreView = CartView['stores'][number];

const lowest = (prices: Array<number | null>) => {
  const known = prices.filter(price => price !== null);
  return known.length ? Math.min(...known) : null;
};

const cardStyle = (selected: boolean) =>
  cn('space-y-3 rounded-2xl border bg-card p-4', selected ? 'border-primary/50 ring-4 ring-primary/10' : 'border-border/70');

/** The products some stores lack, and why every store then shows a second price. */
function PartlyMissing({ coverage, dimmed }: { coverage: NonNullable<CartView['coverage']>; dimmed: string }) {
  const t = useMessages();
  return (
    <section className={cn('rounded-2xl border border-warning/35 bg-warning-soft p-4', dimmed)}>
      <h3 className="flex items-start gap-2 text-base font-semibold">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-gold-foreground" aria-hidden />{t.partlyMissingTitle}
      </h3>
      <ul className="mt-2.5 space-y-1.5 text-base">
        {coverage.partlyMissing.map(line => (
          <li key={`${line.itemId}-${line.product}`}>
            <bdi className="font-semibold"><MixedText text={line.product} /></bdi>
            <span className="text-foreground/75"> · {fill(t.missingIn, { stores: listOf(line.missingIn.map(store => localizedStore(t, store.storeName)), t.lang) })}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2.5 text-sm text-foreground/75">{coverage.sharedCount ? t.partlyMissingHelp : t.noSharedProducts}</p>
    </section>
  );
}

/** Buying the list in several stores: one order per store. */
function SplitCard({ split, stores, busy, dimmed, onEdit }: {
  split: NonNullable<CartView['split']>; stores: CartView['stores']; busy: boolean; dimmed: string; onEdit: CartEditHandler;
}) {
  const t = useMessages();
  return (
    <li className={cardStyle(split.isSelected)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <p className="flex items-start gap-2 text-lg leading-snug font-semibold"><Split className="mt-1 size-5 shrink-0 text-primary" aria-hidden />{t.splitBasket}</p>
          <p className="text-sm text-muted-foreground">{localizedStore(t, split.storeNames.join(' + '))}</p>
          {split.isSelected && <Badge variant="success"><CheckCircle2 />{t.selected}</Badge>}
        </div>
        <p className={cn('shrink-0 font-display text-[1.7rem] leading-tight font-semibold', dimmed)}><Money value={split.totalPriceIls} /></p>
      </div>
      <div className={cn('space-y-1 text-sm text-muted-foreground', dimmed)}>
        <p>{t.splitSeparateOrders}</p>
        <SplitDeliveryNote split={split} stores={stores} />
      </div>
      {!split.isSelected && (
        <Button variant="outline" className="h-11 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: 'split' })}>
          <Split />{t.useSplit}
        </Button>
      )}
    </li>
  );
}

function StoreCard({ store, listCount, total, cheapest, cheapestShared, sharedCount, busy, dimmed, onEdit }: {
  store: StoreView;
  /** Products on the list. Alternatives count as one. */
  listCount: number;
  /** What the store charges for everything it has from the list. */
  total: number | null;
  /** The lowest price of a store that has the whole list. */
  cheapest: number | null;
  /** The lowest price for only the products every store has, and how many those are. Null when every store has the same products. */
  cheapestShared: number | null;
  sharedCount: number;
  busy: boolean;
  dimmed: string;
  onEdit: CartEditHandler;
}) {
  const t = useMessages();
  const missing = store.missingItems;
  const has = store.available?.lineCount ?? 0;
  const shared = store.sharedTotalIls;
  return (
    <li className={cardStyle(store.isSelected)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <p className="flex flex-wrap items-center gap-2 text-lg leading-snug font-semibold">
            {localizedStore(t, store.storeName)}
            {store.isSelected ? <Badge variant="success"><CheckCircle2 />{t.selected}</Badge>
              : store.isRecommended && <Badge variant="gold"><Crown />{t.recommended}</Badge>}
          </p>
          {store.complete || (!missing.length && has > 0) ? (
            <p className="flex items-center gap-1.5 text-sm font-semibold text-success">
              <CheckCircle2 className="size-4 shrink-0" aria-hidden />
              {listCount === 1 ? count(1, t.item, t.items) : fill(t.allProducts, { count: listCount })}
            </p>
          ) : has > 0 && (
            <p className="flex items-center gap-1.5 text-sm font-semibold text-gold-foreground">
              <AlertTriangle className="size-4 shrink-0" aria-hidden />{fill(t.someProducts, { count: has, total: listCount })}
            </p>
          )}
        </div>
        {total !== null && (
          <div className={cn('max-w-1/2 shrink-0 text-end', dimmed)}>
            <p className="font-display text-[1.7rem] leading-tight font-semibold whitespace-nowrap"><Money value={total} /></p>
            <p className="text-sm text-muted-foreground">{missing.length ? t.availablePrice : t.catalogBasketPrice}</p>
          </div>
        )}
      </div>

      {missing.length > 0 && (
        <p className={cn('text-base', dimmed)}>
          {has > 0 ? <bdi><MixedText text={fill(t.missingThere, { items: missing.map(item => item.product).join(', ') })} /></bdi> : t.nothingHere}
        </p>
      )}
      {store.note && !missing.length && <p className="text-base text-gold-foreground">{localizedStoreNote(t, store.note)}</p>}

      {shared !== null && cheapestShared !== null ? (
        <div className={cn('flex items-center justify-between gap-3 rounded-xl bg-surface px-3.5 py-2.5', dimmed)}>
          <p className="text-sm">{fill(t.sharedPrice, { count: sharedCount })}</p>
          <p className="max-w-1/2 shrink-0 text-end">
            <span className="block text-lg leading-snug font-semibold tabular-nums">{formatIls(shared, t.lang)}</span>
            {priceDifference(shared, cheapestShared) === 0
              ? <span className="flex items-start justify-end gap-1 text-sm font-semibold text-gold-foreground"><Trophy className="mt-0.5 size-4 shrink-0" aria-hidden />{t.cheapestStore}</span>
              : <bdi className="block text-sm text-muted-foreground">{formatExtraIls(priceDifference(shared, cheapestShared), t.lang)}</bdi>}
          </p>
        </div>
      ) : store.complete && total !== null && cheapest !== null && (
        <p className={cn('flex items-center gap-1.5 text-sm font-semibold', dimmed, priceDifference(total, cheapest) === 0 ? 'text-gold-foreground' : 'text-muted-foreground')}>
          {priceDifference(total, cheapest) === 0 ? <><Trophy className="size-4" aria-hidden />{t.cheapestStore}</>
            : fill(t.moreThanCheapest, { amount: formatIls(priceDifference(total, cheapest), t.lang) })}
        </p>
      )}

      <div className={cn('space-y-3 empty:hidden', dimmed)}>
        <StoreWebsiteQuote storeKey={store.storeKey} productIds={store.productIds} basketIls={store.complete ? total : null} />
        {store.pricesFrom && <PricesUpdated from={store.pricesFrom} />}
      </div>
      {!store.isSelected && (
        <Button variant="outline" className="h-11 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: store.storeKey })}>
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
  const picker = cart && <ComparedStores storeKeys={cart.storeKeys} busy={busy} onEdit={onEdit} />;
  if (!cart || !stores.length) {
    const pricing = updating && Boolean(cart?.items.length);
    const needsCalculation = !pricing && (cart?.status === 'NEEDS_CALCULATION' || Boolean(cart?.stores.length));
    return (
      <div className="space-y-4">
        {picker}
        <div className="flex flex-col items-center gap-3 rounded-3xl border border-dashed border-border px-6 py-10 text-center">
          <span className="flex size-14 items-center justify-center rounded-full bg-accent text-accent-foreground">
            {pricing ? <Loader2 className="size-6 animate-spin" aria-hidden /> : <Store className="size-6" aria-hidden />}
          </span>
          <p className="max-w-xs text-base leading-relaxed text-muted-foreground">{pricing ? t.updatingPrices : needsCalculation ? t.needsCalculation : t.storesEmpty}</p>
          {needsCalculation && (
            <Button variant="outline" disabled={busy} onClick={() => void onEdit({ op: 'recalculate' })}>
              <RefreshCw aria-hidden />{t.recalculate}
            </Button>
          )}
        </div>
      </div>
    );
  }
  const totalOf = (store: StoreView) => store.complete
    ? (cart.mode === 'cheapest' ? store.cheapestTotalIls : store.preferencesFirstTotalIls) : store.available?.totalIls ?? null;
  const cheapest = lowest(stores.filter(store => store.complete).map(totalOf));
  const cheapestShared = cart.coverage && lowest(stores.map(store => store.sharedTotalIls));
  const listCount = new Set(cart.items.map(item => item.alternativeGroup ?? item.id)).size;
  const split = cart.split;
  const splitKeys = split?.storeKeys ?? [];
  // Stores that were just added have no prices until the comparison is back.
  const waiting = updating ? cart.storeKeys.filter(key => !stores.some(store => store.storeKey === key)).length : 0;
  return (
    <div className="space-y-4">
      {picker}
      {cart.coverage && <PartlyMissing coverage={cart.coverage} dimmed={dimmed} />}
      <ul className="space-y-3">
        {stores.map(store => (
          <StoreCard key={store.storeKey} store={store} listCount={listCount} total={totalOf(store)} cheapest={cheapest} cheapestShared={cheapestShared}
            sharedCount={cart.coverage?.sharedCount ?? 0} busy={busy} dimmed={dimmed} onEdit={onEdit} />
        ))}
        {waiting > 0 && (
          <li className="flex items-center gap-2 rounded-2xl border border-dashed border-border p-4 text-base text-muted-foreground">
            <Loader2 className="size-5 animate-spin" aria-hidden />{t.updatingPrices}
          </li>
        )}
        {split && splitKeys.length >= 2 && splitKeys.every(key => PRODUCTION_STORES.includes(key)) && (
          <SplitCard split={split} stores={stores} busy={busy} dimmed={dimmed} onEdit={onEdit} />
        )}
      </ul>
      {cart.selectedStoreKey && (
        <Button variant="ghost" className="h-11 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: null })}>
          <Sparkles />{t.showRecommendation}
        </Button>
      )}
      <p className="text-sm text-muted-foreground">{t.onlineCheckoutNote}</p>
    </div>
  );
}
