'use client';

import { AlertTriangle, Check, Crown, Sparkles, Split, Store, Trophy } from 'lucide-react';
import { SplitDeliveryNote } from '@/components/cart/split-delivery-note';
import { StoreWebsiteQuote } from '@/components/cart/store-website-quote';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { MixedText } from '@/components/ui/mixed-text';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill, formatIls, priceDifference } from '@/lib/client/format';
import { localizedStore, localizedStoreNote, useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

type StoreView = CartView['stores'][number];

/** "Rami Levy · store 039" -> "RL". */
function initials(storeName: string): string {
  const brand = storeName.split('·')[0]?.trim() ?? storeName;
  return brand.split(/\s+/u).filter(Boolean).slice(0, 2).map(word => word[0]!.toUpperCase()).join('') || '?';
}

/** Buying the list in several stores: one order per store. */
function SplitCard({ split, stores, busy, onEdit }: { split: NonNullable<CartView['split']>; stores: CartView['stores']; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  const byStore = new Map<string, string[]>();
  for (const line of split.lines) byStore.set(line.storeName, [...(byStore.get(line.storeName) ?? []), line.product]);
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
        <div className="text-end">
          <p className="font-display text-[1.7rem] leading-none font-semibold"><Money value={split.totalPriceIls} /></p>
          <p className="text-xs text-muted-foreground">{t.catalogPrice}</p>
        </div>
      </div>
      <ul className="mt-3 space-y-1 rounded-xl bg-surface p-3 text-xs">
        {[...byStore].map(([storeName, products]) => (
          <li key={storeName}><span className="font-semibold">{localizedStore(t, storeName)}:</span> <bdi><MixedText text={products.join(', ')} /></bdi></li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">{t.splitSeparateOrders}</p>
      <div className="mt-2"><SplitDeliveryNote split={split} stores={stores} /></div>
      {!split.isSelected && (
        <Button variant="outline" className="mt-3 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: 'split' })}>
          <Split />{t.useSplit}
        </Button>
      )}
    </li>
  );
}

function StoreCard({ store, cartItems, cheapest, highest, revision, busy, onEdit, onAsk }: {
  store: StoreView;
  cartItems: CartView['items'];
  cheapest: number | null;
  highest: number | null;
  revision: number;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const complete = store.complete && typeof store.cheapestTotalIls === 'number';
  const total = store.cheapestTotalIls ?? 0;
  const isCheapest = complete && cheapest !== null && priceDifference(total, cheapest) === 0;
  const difference = complete && cheapest !== null ? priceDifference(total, cheapest) : 0;
  const width = complete && highest ? Math.max(12, (total / highest) * 100) : 0;

  return (
    <li className={cn('rounded-3xl border bg-card p-5 shadow-soft transition', store.isSelected ? 'border-primary/40 ring-4 ring-primary/10' : 'border-border/70')}>
      <div className="flex items-start gap-3">
        <span aria-hidden className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-accent font-display text-base font-semibold text-accent-foreground">
          {initials(localizedStore(t, store.storeName))}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{localizedStore(t, store.storeName)}</p>
          <div className="mt-1 flex flex-wrap gap-1">
            {store.isRecommended && <Badge variant="gold"><Crown />{t.recommended}</Badge>}
            {store.isSelected && <Badge variant="success"><Check />{t.selected}</Badge>}
            {!store.complete && <Badge variant="warning"><AlertTriangle />{t.incomplete}</Badge>}
          </div>
        </div>
        {complete && <p className="font-display text-[1.7rem] leading-none font-semibold"><Money value={total} /></p>}
      </div>

      {complete ? (
        <>
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div className={cn('h-full rounded-full transition-[width] duration-500', isCheapest ? 'bg-gold' : 'bg-primary/45')} style={{ width: `${width}%` }} />
          </div>
          <p className={cn('mt-2 flex items-center gap-1.5 text-xs font-semibold', isCheapest ? 'text-gold-foreground' : 'text-muted-foreground')}>
            {isCheapest ? <><Trophy className="size-3.5" />{t.cheapestStore}</> : fill(t.moreThanCheapest, { amount: formatIls(difference, t.lang) })}
          </p>
          <dl className="mt-3 grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-surface p-2.5">
              <dt className="text-xs text-muted-foreground">{t.lowestPrice}</dt>
              <dd className="mt-0.5 text-sm font-semibold tabular-nums">{formatIls(store.cheapestTotalIls, t.lang)}</dd>
            </div>
            <div className="rounded-xl bg-surface p-2.5">
              <dt className="text-xs text-muted-foreground">{t.withWishes}</dt>
              <dd className="mt-0.5 text-sm font-semibold tabular-nums">
                {formatIls(store.preferencesFirstTotalIls, t.lang)}
                {!!store.preferencesPossible && (
                  <span className="ms-1 text-xs font-normal text-muted-foreground">({store.preferencesFirstSatisfied}/{store.preferencesPossible})</span>
                )}
              </dd>
            </div>
          </dl>
        </>
      ) : (
        <ul className="mt-3 space-y-1 rounded-xl bg-warning-soft p-3 text-xs text-foreground/75">
          {store.missingItems.map(item => (
            <li key={`${item.itemId}-${item.product}`}><bdi className="font-semibold text-foreground"><MixedText text={item.product} /></bdi>: {t.lang === 'en' ? item.reason : t.itemUnavailable}</li>
          ))}
          {store.note && <li>{localizedStoreNote(t, store.note)}</li>}
        </ul>
      )}
      <StoreWebsiteQuote storeKey={store.storeKey} products={store.onlineProducts} />
      {store.isSelected && !store.complete && store.missingItems.length > 0 && (
        <div className="mt-3"><StoreSubstitutes defaultOpen storeKey={store.storeKey} items={store.missingItems} cartItems={cartItems} revision={revision} busy={busy} onEdit={onEdit} onAsk={onAsk} /></div>
      )}
      {!store.isSelected && (
        <Button variant="outline" className="mt-3 w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: store.storeKey })}>
          <Store />{t.useStore}
        </Button>
      )}
    </li>
  );
}

export function StoreComparison({ cart, busy, onEdit, onAsk }: { cart: CartView | null; busy: boolean; onEdit: CartEditHandler; onAsk?: (text: string) => void }) {
  const t = useMessages();
  if (!cart || !cart.stores.length) {
    return (
      <div className="flex flex-col items-center gap-3 rounded-3xl border border-dashed border-border px-6 py-12 text-center">
        <span className="flex size-14 items-center justify-center rounded-full bg-accent text-accent-foreground"><Store className="size-6" /></span>
        <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">{cart?.status === 'NEEDS_CALCULATION' ? t.needsCalculation : t.storesEmpty}</p>
      </div>
    );
  }
  const totals = cart.stores.filter(store => store.complete && typeof store.cheapestTotalIls === 'number').map(store => store.cheapestTotalIls!);
  const cheapest = totals.length ? Math.min(...totals) : null;
  const highest = totals.length ? Math.max(...totals) : null;
  return (
    <div className="space-y-4">
      <p className="text-sm leading-relaxed text-muted-foreground">{t.snapshotComparison}</p>
      <ul className="space-y-3">
        {cart.stores.map(store => (
          <StoreCard key={store.storeKey} store={store} cartItems={cart.items} cheapest={cheapest} highest={highest} revision={cart.revision} busy={busy} onEdit={onEdit} onAsk={onAsk} />
        ))}
        {cart.split && <SplitCard split={cart.split} stores={cart.stores} busy={busy} onEdit={onEdit} />}
      </ul>
      {cart.selectedStoreKey && (
        <Button variant="ghost" className="w-full" disabled={busy} onClick={() => void onEdit({ op: 'select_store', storeKey: null })}>
          <Sparkles />{t.showRecommendation}
        </Button>
      )}
      {cart.balancedMaxPriceIls !== null && cart.mode === 'balanced' && (
        <p className="text-xs text-muted-foreground">{fill(t.balancedNote, { amount: formatIls(cart.balancedMaxPriceIls, t.lang) })}</p>
      )}
    </div>
  );
}
