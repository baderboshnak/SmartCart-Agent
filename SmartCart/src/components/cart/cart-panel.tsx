'use client';

import {
  AlertTriangle, CheckCircle2, ExternalLink, Info, Loader2, RefreshCw, ShieldAlert, ShoppingBasket, Split, Store, Tags, Trash2
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { CartItemRow } from '@/components/cart/cart-item-row';
import { MissingProducts } from '@/components/cart/missing-products';
import { basketsToCompare, preferencesExtraIls } from '@/lib/client/basket-choices';
import { newestFirst } from '@/lib/client/cart-order';
import { RecentRemoval, RecordPurchase, RemovedItems, UndoButton } from '@/components/cart/cart-history';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { PartTransfer } from '@/components/cart/basket-transfer';
import { StoreCheckout } from '@/components/cart/store-checkout';
import { MixedText } from '@/components/ui/mixed-text';
import { PricesUpdated } from '@/components/stores/prices-updated';
import { ComparedStores } from '@/components/stores/store-picker';
import { PRICES_OLD_AFTER_MS } from '@/lib/catalog/production-stores';
import { isStoreRetailer } from '@/lib/checkout/types';
import { retailerCartUrl } from '@/lib/checkout/wizstore-retailers';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { count, fill, formatExtraIls, formatIls, priceAge } from '@/lib/client/format';
import { localizedStore, localizedStoreNote, useMessages } from '@/lib/i18n/locale';
import { BASKET_CHOICE_MODES, type BasketChoiceMode } from '@/lib/shared/types';
import { cn } from '@/lib/utils';

function Notice({ tone, icon: Icon, title, children }: {
  tone: 'warning' | 'danger' | 'info';
  icon: typeof Info;
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex gap-3 rounded-2xl border p-4',
        tone === 'danger' && 'border-destructive/25 bg-destructive/5',
        tone === 'warning' && 'border-warning/35 bg-warning-soft',
        tone === 'info' && 'border-border bg-info-soft'
      )}
    >
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-full',
          tone === 'danger' && 'bg-destructive/10 text-destructive',
          tone === 'warning' && 'bg-gold/20 text-gold-foreground',
          tone === 'info' && 'bg-card text-primary'
        )}
      >
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-1.5 text-sm">
        <p className="font-semibold">{title}</p>
        {children}
      </div>
    </div>
  );
}

/** Shown only when the prices of the basket are old. A basket priced days ago can be priced again. */
function OldPrices({ cart, lines, busy, onEdit }: {
  cart: CartView; lines: NonNullable<CartView['basket']>['lines']; busy: boolean; onEdit: CartEditHandler;
}) {
  const t = useMessages();
  const stores = new Set(lines.map(line => line.storeKey));
  const [oldest] = cart.stores.flatMap(store => stores.has(store.storeKey) && store.pricesFrom ? [store.pricesFrom] : []).sort();
  if (!oldest || !priceAge(oldest).old) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <PricesUpdated from={oldest} />
      {cart.calculatedAt && Date.now() - Date.parse(cart.calculatedAt) > PRICES_OLD_AFTER_MS && (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void onEdit({ op: 'recalculate' })}><RefreshCw aria-hidden />{t.recalculate}</Button>
      )}
    </div>
  );
}

/** Which store, how much of the list it has, and the total. The main action follows inside the same card. */
function BasketSummary({ cart, busy, updating, onEdit, children }: {
  cart: CartView;
  busy: boolean;
  updating: boolean;
  onEdit: CartEditHandler;
  children?: React.ReactNode;
}) {
  const t = useMessages();
  const { basket, partialBasket } = cart;
  const shown = basket ?? partialBasket;
  if (!shown) return null;
  const has = basket ? basket.lines.length : partialBasket!.lineCount;
  const all = basket ? has : partialBasket!.listCount;
  return (
    <section className="space-y-3.5 rounded-2xl border border-primary/25 bg-card p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1.5">
          <p className="flex items-start gap-2 text-lg leading-snug font-semibold">
            {basket?.isSplit ? <Split className="mt-1 size-5 shrink-0 text-primary" aria-hidden /> : <Store className="mt-1 size-5 shrink-0 text-primary" aria-hidden />}
            <span>{localizedStore(t, shown.storeName)}</span>
          </p>
          <p className={cn('flex items-center gap-1.5 text-sm font-semibold', has < all ? 'text-gold-foreground' : 'text-success')}>
            {has < all ? <AlertTriangle className="size-4 shrink-0" aria-hidden /> : <CheckCircle2 className="size-4 shrink-0" aria-hidden />}
            {has < all ? fill(t.someProducts, { count: has, total: all }) : all === 1 ? count(1, t.item, t.items) : fill(t.allProducts, { count: all })}
          </p>
          {cart.budget && (
            <p className="text-sm text-muted-foreground">
              {fill(cart.budget.exclusive ? t.budgetUnder : t.budgetUpTo, { amount: formatIls(cart.budget.amountIls, t.lang) })}
            </p>
          )}
        </div>
        <div className="shrink-0 text-end" aria-busy={updating}>
          <p className="text-sm text-muted-foreground">{updating ? t.updatingPrices : t.basketEstimate}</p>
          <p className={cn('font-display text-[1.9rem] leading-tight font-semibold text-gold transition-opacity', updating && 'opacity-45')}><Money value={shown.totalPriceIls} /></p>
        </div>
      </div>
      {basket?.isSplit && <p className="text-sm text-muted-foreground">{t.splitSeparateOrders}</p>}
      {cart.selectedStoreUnavailable && shown.storeKey !== cart.selectedStoreKey && (
        <p className="text-sm text-muted-foreground">{t.selectedStoreUnavailable}</p>
      )}
      <OldPrices cart={cart} lines={shown.lines} busy={busy || updating} onEdit={onEdit} />
      <BasketChoices cart={cart} busy={busy} updating={updating} onEdit={onEdit} />
      {children}
    </section>
  );
}

function BasketChoices({ cart, busy, updating, onEdit }: { cart: CartView; busy: boolean; updating: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  const choices = basketsToCompare(cart);
  const basket = cart.basket;
  if (!choices || !basket) return null;

  const extraIls = preferencesExtraIls(choices);
  const labels: Record<BasketChoiceMode, string> = { cheapest: t.basketChoiceCheapest, 'preferences-first': t.basketChoicePreferred };
  const needsPrices = BASKET_CHOICE_MODES.some(mode => choices[mode] === undefined);
  const showStores = basket.isSplit || Object.values(choices).some(choice => choice && choice.storeName !== basket.storeName);

  return (
    <div className="space-y-1.5">
      <ToggleGroup type="single" aria-label={t.basketChoiceLabel} disabled={busy}
        value={cart.mode}
        onValueChange={value => {
          if ((value === 'cheapest' || value === 'preferences-first') && choices[value]) {
            void onEdit({ op: 'set_mode', mode: value });
          }
        }}
      >
        {BASKET_CHOICE_MODES.map(mode => {
          const choice = choices[mode];
          return (
            <ToggleGroupItem key={mode} value={mode} disabled={!choice}
              className="min-w-0 flex-col items-start gap-0.5 border border-transparent px-3 py-2 text-start data-[state=on]:border-primary/40">
              <span className="text-sm">{labels[mode]}</span>
              <span className={cn('flex flex-wrap items-baseline gap-x-1.5 text-sm tabular-nums transition-opacity', updating && 'opacity-45')}>
                {choice ? formatIls(choice.totalPriceIls, t.lang) : choice === null ? t.basketChoiceUnavailable : '—'}
                {mode === 'preferences-first' && extraIls > 0 && <bdi className="font-normal text-muted-foreground">{formatExtraIls(extraIls, t.lang)}</bdi>}
              </span>
              {choice && showStores && (
                <span className="text-sm font-normal text-muted-foreground">{localizedStore(t, choice.storeName)}</span>
              )}
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>
      {needsPrices && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>{t.basketChoiceNeedsPrices}</span>
          <Button size="sm" variant="outline" disabled={busy || updating} onClick={() => void onEdit({ op: 'recalculate' })}>{t.recalculate}</Button>
        </div>
      )}
    </div>
  );
}

function EmptyCart() {
  const t = useMessages();
  return (
    <div className="flex flex-col items-center gap-4 rounded-3xl border border-dashed border-border px-6 py-10 text-center animate-in fade-in duration-300">
      <span className="relative flex size-16 items-center justify-center">
        <span aria-hidden className="absolute -inset-3 rounded-full bg-accent/60" />
        <span className="relative flex size-16 items-center justify-center rounded-full bg-card text-primary shadow-soft">
          <ShoppingBasket className="size-7" />
        </span>
      </span>
      <div className="space-y-1.5">
        <p className="font-display text-xl font-semibold">{t.emptyCartTitle}</p>
        <p className="mx-auto max-w-xs text-base leading-relaxed text-muted-foreground">{t.emptyCartBody}</p>
      </div>
    </div>
  );
}

/** The customer's cart on the websites of the stores being compared. */
function RetailerCartLinks({ storeKeys }: { storeKeys: string[] }) {
  const t = useMessages();
  const retailerNames: Readonly<Record<string, string>> = t.retailerNames;
  const links = storeKeys.map(storeKey => storeKey.split(':')[0]!)
    .flatMap(retailer => retailerCartUrl(retailer) ? [{ retailer, url: retailerCartUrl(retailer)!, name: retailerNames[retailer] ?? retailer }] : []);
  if (!links.length) return null;
  return (
    <section className="space-y-2.5 rounded-2xl border border-border/70 bg-card p-4">
      <div>
        <h3 className="text-base font-semibold">{t.retailerCarts}</h3>
        <p className="text-sm text-muted-foreground">{t.retailerCartsHelp}</p>
      </div>
      <ul className="flex flex-wrap gap-2">
        {links.map(({ retailer, url, name }) => (
          <li key={retailer}>
            <Button asChild variant="outline">
              <RetailerCartLink href={url} aria-label={fill(t.retailerViewCart, { store: name })}>
                {name}<ExternalLink className="text-muted-foreground" aria-hidden />
              </RetailerCartLink>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CartPanel({ cart, busy, updating, onEdit: saveEdit, onAsk, onCompare }: {
  cart: CartView | null;
  busy: boolean;
  /** Edits are being saved and priced: prices are dimmed, and actions on the priced basket wait. */
  updating: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
  /** Show the store comparison. */
  onCompare?: () => void;
}) {
  const t = useMessages();
  const [recentlyRemovedId, setRecentlyRemovedId] = useState<string | null>(null);
  const [manualOrder, setManualOrder] = useState<{ storeKey: string; isSplit: boolean } | null>(null);
  const itemsHeading = useRef<HTMLHeadingElement>(null);
  const hasItems = Boolean(cart?.items.length);
  // The quick undo is for the product just removed: any later change (emptying the cart) ends it.
  const onEdit: CartEditHandler = operation => {
    setRecentlyRemovedId(operation.op === 'remove_item' ? operation.itemId : null);
    return saveEdit(operation);
  };
  useEffect(() => {
    if (!hasItems) setManualOrder(null);
  }, [hasItems]);
  if (!cart) {
    return <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t.loadingCart}</div>;
  }
  const latestRemoval = cart.removedItems.find(item => item.itemId === recentlyRemovedId);
  const recentRemoval = latestRemoval
    ? <RecentRemoval key={latestRemoval.itemId} removed={latestRemoval} busy={busy} onEdit={onEdit} onDone={() => setRecentlyRemovedId(null)} />
    : null;

  if (cart.status === 'EMPTY') {
    return (
      <div className="space-y-4">
        {recentRemoval}
        <EmptyCart />
        <ComparedStores storeKeys={cart.storeKeys} busy={busy} onEdit={onEdit} />
        <UndoButton cart={cart} busy={busy} onEdit={onEdit} />
        <RemovedItems cart={cart} busy={busy} onEdit={onEdit} />
        <RetailerCartLinks storeKeys={cart.storeKeys} />
      </div>
    );
  }

  const basket = cart.basket;
  const checkoutParts = cart.status === 'COMPLETE' ? basket?.parts ?? [] : [];
  const isSplit = Boolean(basket?.isSplit);
  const manualPart = manualOrder && manualOrder.isSplit === isSplit
    ? checkoutParts.find(part => !isSplit || part.storeKey === manualOrder.storeKey)
    : undefined;
  const lines = new Map((basket ?? cart.partialBasket)?.lines.map(line => [line.itemId, line]));
  // Without a complete basket, the store shown is the chosen one, or the one with the most products.
  const shownStore = basket ? undefined : cart.stores.find(store => store.storeKey === (cart.partialBasket?.storeKey ?? cart.selectedStoreKey));
  const missingIds = new Set([...(shownStore?.missingItems ?? []), ...cart.missingItems].map(item => item.itemId));
  const missing = cart.items.filter(item => missingIds.has(item.id) && !lines.has(item.id));
  const listed = cart.items.filter(item => !missing.includes(item));
  const unassignedMissingItems = cart.missingItems.filter(item => !item.itemId);
  const recalculate = () => onEdit({ op: 'recalculate' });
  const locked = busy || updating;

  function toggleProductLinks(storeKey: string) {
    if (manualPart?.storeKey === storeKey) {
      setManualOrder(null);
      return;
    }
    setManualOrder({ storeKey, isSplit });
    itemsHeading.current?.focus({ preventScroll: true });
    itemsHeading.current?.scrollIntoView({ block: 'nearest' });
  }

  return (
    <div className="space-y-5">
      {recentRemoval}
      <BasketSummary cart={cart} busy={busy} updating={updating} onEdit={onEdit}>
        {checkoutParts.map(part => part.basketLink ? (
          <PartTransfer key={part.storeKey} cart={cart} part={part} busy={locked} onEdit={onEdit} onAsk={onAsk} />
        ) : isStoreRetailer(part.retailer) && (
          <StoreCheckout key={part.storeKey} storeKey={part.storeKey} storeName={part.storeName} revision={cart.revision} disabled={locked}
            lines={basket?.lines.filter(line => line.storeKey === part.storeKey) ?? []} cartItems={cart.items}
            onEdit={onEdit} onAsk={onAsk} isSplit={isSplit}
            manual={manualPart?.storeKey === part.storeKey} onToggleManual={() => toggleProductLinks(part.storeKey)} />
        ))}
      </BasketSummary>

      {updating && !basket && !cart.partialBasket && cart.status !== 'NO_COMPLETE_BASKET' && (
        <p className="flex items-center gap-2 rounded-2xl border border-border/70 bg-card px-4 py-3.5 text-base text-muted-foreground">
          <Loader2 className="size-5 animate-spin" aria-hidden />{t.updatingPrices}
        </p>
      )}

      {!updating && cart.status === 'NEEDS_CALCULATION' && (
        <Notice tone="warning" icon={RefreshCw} title={t.needsCalculationTitle}>
          <p className="text-foreground/75">{t.needsCalculation}</p>
          <Button className="mt-1" disabled={busy} onClick={recalculate}>
            {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}{t.recalculate}
          </Button>
        </Notice>
      )}

      {cart.status === 'NO_COMPLETE_BASKET' && !missing.length && !unassignedMissingItems.length && (
        <Notice tone="warning" icon={AlertTriangle} title={shownStore?.note ? localizedStoreNote(t, shownStore.note) : t.noCompleteBasketTitle} />
      )}

      {!updating && cart.status === 'VERIFICATION_FAILED' && (
        <Notice tone="danger" icon={ShieldAlert} title={t.verificationFailedTitle}>
          <p className="text-foreground/75">{t.verificationFailed}</p>
          <Button variant="outline" className="mt-1" disabled={busy} onClick={recalculate}><RefreshCw />{t.recalculate}</Button>
        </Notice>
      )}

      <MissingProducts cart={cart} items={missing} store={shownStore} busy={locked} onEdit={onEdit} onAsk={onAsk} onCompare={onCompare} />

      {unassignedMissingItems.length > 0 && (
        <Notice tone="warning" icon={AlertTriangle} title={t.missingEverywhereTitle}>
          {unassignedMissingItems.map(item => (
            <p key={item.product}><bdi><MixedText text={item.product} /></bdi></p>
          ))}
        </Notice>
      )}

      {listed.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
            <h3 ref={itemsHeading} tabIndex={-1} className="text-base font-semibold">{t.itemsTitle}</h3>
            <UndoButton cart={cart} busy={busy} onEdit={onEdit} />
          </div>
          {manualPart && <p role="status" className="text-sm text-muted-foreground">{fill(t.checkoutManualHint, { store: localizedStore(t, manualPart.storeName) })}</p>}
          <ul className="overflow-hidden rounded-2xl border border-border/70 bg-card divide-y divide-border/60">
            {newestFirst(listed).map(item => {
              const line = lines.get(item.id);
              return (
                <CartItemRow key={item.id} item={item} line={line} basketComplete={Boolean(basket)} isSplit={isSplit}
                  manual={Boolean(manualPart && line?.storeKey === manualPart.storeKey)}
                  revision={cart.revision} busy={busy} updating={updating} onEdit={onEdit} onAsk={onAsk} />
              );
            })}
          </ul>
        </section>
      )}

      <RemovedItems cart={cart} busy={busy} onEdit={onEdit} />

      <section className="space-y-2.5">
        <h3 className="text-base font-semibold">{t.otherOptions}</h3>
        <div className="flex flex-wrap items-start gap-2">
          {basket && onAsk && (
            <Button variant="outline" disabled={busy} onClick={() => onAsk(t.checkPromotions)}><Tags aria-hidden />{t.checkPromotions}</Button>
          )}
          {checkoutParts.filter(part => basket?.lines.some(line => line.storeKey === part.storeKey && line.products.length > 0)).map(part => (
            <RecordPurchase key={part.storeKey} storeKey={part.storeKey} revision={cart.revision} busy={locked}
              storeLabel={isSplit ? localizedStore(t, part.storeName) : undefined} />
          ))}
          <Button variant="outline" disabled={busy} className="hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive"
            onClick={() => { if (window.confirm(t.clearConfirm)) void onEdit({ op: 'clear' }); }}>
            <Trash2 aria-hidden />{t.clear}
          </Button>
        </div>
      </section>

      <RetailerCartLinks storeKeys={cart.storeKeys} />
    </div>
  );
}
