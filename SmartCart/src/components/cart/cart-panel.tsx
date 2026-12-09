'use client';

import {
  AlertTriangle, ChevronDown, ExternalLink, Info, Loader2, RefreshCw, ShieldAlert, ShoppingBasket, Split, Store, Trash2
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { CartItemRow } from '@/components/cart/cart-item-row';
import { newestFirst } from '@/lib/client/cart-order';
import { RecentRemoval, RecordPurchase, RemovedItems, UndoButton } from '@/components/cart/cart-history';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { BasketLinkCheckout } from '@/components/cart/basket-link-checkout';
import { StoreCheckout } from '@/components/cart/store-checkout';
import { MixedText } from '@/components/ui/mixed-text';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import { isStoreRetailer } from '@/lib/checkout/types';
import { retailerCartUrl } from '@/lib/checkout/wizstore-retailers';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill, formatIls } from '@/lib/client/format';
import { localizedStore, localizedStoreNote, useMessages } from '@/lib/i18n/locale';
import { BASKET_CHOICE_MODES, type BasketChoiceMode } from '@/lib/shared/types';
import { cn } from '@/lib/utils';

type Basket = NonNullable<CartView['basket']>;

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

function BasketSummary({ cart, basket }: { cart: CartView; basket: Basket }) {
  const t = useMessages();
  return (
    <section className="rounded-2xl border border-primary/25 bg-card px-4 py-3.5">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="flex items-start gap-2 font-semibold">
            {basket.isSplit ? <Split className="mt-0.5 size-4 shrink-0 text-primary" /> : <Store className="mt-0.5 size-4 shrink-0 text-primary" />}
            <span>{basket.isSplit ? t.splitBasket : localizedStore(t, basket.storeName)}</span>
          </p>
          {basket.isSplit && <p className="mt-1 text-xs text-muted-foreground">{t.splitSeparateOrders}</p>}
          {cart.budget && (
            <p className="mt-1 text-xs text-muted-foreground">
              {fill(cart.budget.exclusive ? t.budgetUnder : t.budgetUpTo, { amount: formatIls(cart.budget.amountIls, t.lang) })}
            </p>
          )}
        </div>
        <div className="shrink-0 text-end">
          <p className="text-xs text-muted-foreground">{t.basketEstimate}</p>
          <p className="font-display text-[1.65rem] leading-tight font-semibold text-gold"><Money value={basket.totalPriceIls} /></p>
        </div>
      </div>
      {cart.selectedStoreUnavailable && <p className="mt-2 text-xs text-muted-foreground">{t.selectedStoreUnavailable}</p>}
    </section>
  );
}

function BasketChoices({ cart, busy, onEdit }: { cart: CartView; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  const choices = cart.basketChoices;
  const basket = cart.basket;
  if (!choices || !basket) return null;

  const labels: Record<BasketChoiceMode, string> = { cheapest: t.basketChoiceCheapest, 'preferences-first': t.basketChoicePreferred };
  const needsPrices = BASKET_CHOICE_MODES.some(mode => choices[mode] === undefined);
  const showStores = basket.isSplit || Object.values(choices).some(choice => choice && choice.storeName !== basket.storeName);

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted-foreground">{t.basketChoiceLabel}</p>
      <ToggleGroup type="single" aria-label={t.basketChoiceLabel} disabled={busy}
        value={cart.mode === 'balanced' ? '' : cart.mode}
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
              <span className="tabular-nums">{choice ? <Money value={choice.totalPriceIls} /> : choice === null ? t.basketChoiceUnavailable : '—'}</span>
              {choice && showStores && (
                <span className="font-normal text-muted-foreground">{localizedStore(t, choice.storeName)}</span>
              )}
            </ToggleGroupItem>
          );
        })}
      </ToggleGroup>
      {needsPrices && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t.basketChoiceNeedsPrices}</span>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void onEdit({ op: 'recalculate' })}>{t.recalculate}</Button>
        </div>
      )}
    </div>
  );
}

function EmptyCart() {
  const t = useMessages();
  return (
    <div className="flex flex-col items-center gap-4 rounded-3xl border border-dashed border-border px-6 py-12 text-center animate-in fade-in duration-300">
      <span className="relative flex size-16 items-center justify-center">
        <span aria-hidden className="absolute -inset-3 rounded-full bg-accent/60" />
        <span className="relative flex size-16 items-center justify-center rounded-full bg-card text-primary shadow-soft">
          <ShoppingBasket className="size-7" />
        </span>
      </span>
      <div className="space-y-1.5">
        <p className="font-display text-xl font-semibold">{t.emptyCartTitle}</p>
        <p className="mx-auto max-w-xs text-sm leading-relaxed text-muted-foreground">{t.emptyCartBody}</p>
      </div>
    </div>
  );
}

function RetailerCartLinks() {
  const t = useMessages();
  const retailerNames: Readonly<Record<string, string>> = t.retailerNames;
  return (
    <section className="space-y-2 rounded-2xl border border-border/70 bg-card p-4">
      <h3 className="font-semibold">{t.retailerCarts}</h3>
      <p className="text-xs text-muted-foreground">{t.retailerCartsHelp}</p>
      <div className="flex flex-wrap gap-2">
        {PRODUCTION_STORES.map(storeKey => {
          const retailer = storeKey.split(':')[0]!;
          const url = retailerCartUrl(retailer);
          return url && (
            <Button key={retailer} asChild variant="outline" className="min-h-11 flex-1">
              <RetailerCartLink href={url}><ExternalLink />{fill(t.basketLinkEditCart, { store: retailerNames[retailer] ?? retailer })}</RetailerCartLink>
            </Button>
          );
        })}
      </div>
    </section>
  );
}

function CartOptionsSummary({ label }: { label: string }) {
  return (
    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
      {label}<ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden />
    </summary>
  );
}

export function CartPanel({ cart, busy, onEdit, onAsk }: {
  cart: CartView | null;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const [recentlyRemovedId, setRecentlyRemovedId] = useState<string | null>(null);
  const [manualOrder, setManualOrder] = useState<{ storeKey: string; isSplit: boolean } | null>(null);
  const itemsHeading = useRef<HTMLHeadingElement>(null);
  const hasItems = Boolean(cart?.items.length);
  useEffect(() => {
    if (!hasItems) setManualOrder(null);
  }, [hasItems]);
  if (!cart) {
    return <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t.loadingCart}</div>;
  }
  const latestRemoval = cart.removedItems.find(item => item.itemId === recentlyRemovedId);
  const recentRemoval = latestRemoval
    ? <RecentRemoval key={`${latestRemoval.itemId}:${latestRemoval.removedAt}`} removed={latestRemoval} busy={busy} onEdit={onEdit} />
    : null;
  const editItem: CartEditHandler = async operation => {
    const saved = await onEdit(operation);
    if (saved && operation.op === 'remove_item') setRecentlyRemovedId(operation.itemId);
    return saved;
  };

  if (cart.status === 'EMPTY') {
    const showRetailerCarts = cart.removedItems.length > 0;
    return (
      <div className="space-y-4">
        <EmptyCart />
        {recentRemoval}
        {showRetailerCarts && <RetailerCartLinks />}
        <details className="group rounded-2xl border border-border/70">
          <CartOptionsSummary label={t.cartMoreOptions} />
          <div className="space-y-3 px-4 pb-4">
            <UndoButton cart={cart} busy={busy} onEdit={onEdit} />
            <RemovedItems cart={cart} busy={busy} onEdit={onEdit} />
            {!showRetailerCarts && <RetailerCartLinks />}
          </div>
        </details>
      </div>
    );
  }

  const basket = cart.basket;
  const checkoutParts = cart.status === 'COMPLETE' ? basket?.parts ?? [] : [];
  const isSplit = Boolean(basket?.isSplit);
  const manualPart = manualOrder && manualOrder.isSplit === isSplit
    ? checkoutParts.find(part => !isSplit || part.storeKey === manualOrder.storeKey)
    : undefined;
  const selectedStore = cart.stores.find(store => store.isSelected && !store.complete);
  const lines = new Map((basket?.lines ?? []).map(line => [line.itemId, line]));
  const missingItems = new Map<string, string>();
  for (const item of [...(selectedStore?.missingItems ?? []), ...cart.missingItems]) {
    if (item.itemId) missingItems.set(item.itemId, t.lang === 'en' && item.reason ? item.reason : t.itemUnavailable);
  }
  const unassignedMissingItems = cart.missingItems.filter(item => !item.itemId);
  const recalculate = () => onEdit({ op: 'recalculate' });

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
    <div className="space-y-4">
      {recentRemoval}
      {basket && <BasketSummary cart={cart} basket={basket} />}
      {basket && !basket.stockConfirmed && <p role="status" className="text-xs text-muted-foreground">{t.basketStockPending}</p>}

      {cart.status === 'NEEDS_CALCULATION' && (
        <Notice tone="warning" icon={RefreshCw} title={t.needsCalculationTitle}>
          <p className="text-foreground/75">{t.needsCalculation}</p>
          <Button size="sm" className="mt-1" disabled={busy} onClick={recalculate}>
            {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}{t.recalculate}
          </Button>
        </Notice>
      )}

      {cart.status === 'NO_COMPLETE_BASKET' && (
        <Notice tone="warning" icon={AlertTriangle} title={selectedStore ? fill(t.resolveSelectedStore, { store: localizedStore(t, selectedStore.storeName) }) : t.noCompleteBasketTitle}>
          {selectedStore && (
            <>
              {selectedStore.note && <p>{localizedStoreNote(t, selectedStore.note)}</p>}
              <StoreSubstitutes storeKey={selectedStore.storeKey} items={selectedStore.missingItems} cartItems={cart.items} revision={cart.revision} busy={busy} onEdit={onEdit} onAsk={onAsk} />
            </>
          )}
        </Notice>
      )}

      {cart.status === 'VERIFICATION_FAILED' && (
        <Notice tone="danger" icon={ShieldAlert} title={t.verificationFailedTitle}>
          <p className="text-foreground/75">{t.verificationFailed}</p>
          {t.lang === 'en' && cart.verification?.failures.slice(0, 2).map(failure => <p key={failure} className="text-xs text-muted-foreground">{failure}</p>)}
          <Button size="sm" variant="outline" className="mt-1" disabled={busy} onClick={recalculate}><RefreshCw />{t.recalculate}</Button>
        </Notice>
      )}

      {checkoutParts.map(part => {
        const orderLines = basket?.lines.filter(line => line.storeKey === part.storeKey) ?? [];
        if (part.basketLink) {
          return <BasketLinkCheckout key={`${part.storeKey}:${cart.revision}`} storeKey={part.storeKey} revision={cart.revision}
            store={localizedStore(t, part.storeName)} editUrl={part.basketLink.editUrl}
            available={part.basketLink.available} reviewList={part.basketLink.reviewList}
            reviewStockAtRetailer={part.basketLink.reviewStockAtRetailer}
            disabled={busy} lines={orderLines} cartItems={cart.items} onEdit={onEdit} onAsk={onAsk} />;
        }
        return (
          <StoreCheckout key={part.storeKey} storeKey={part.storeKey} storeName={part.storeName} revision={cart.revision} disabled={busy}
            lines={orderLines} cartItems={cart.items}
            onEdit={onEdit} onAsk={onAsk} isSplit={isSplit}
            manual={manualPart?.storeKey === part.storeKey} onToggleManual={() => toggleProductLinks(part.storeKey)} />
        );
      })}

      <section className="space-y-2">
        <h3 ref={itemsHeading} tabIndex={-1} className="text-sm font-semibold">{t.itemsTitle}</h3>
        <BasketChoices cart={cart} busy={busy} onEdit={onEdit} />
        {manualPart && <p role="status" className="text-xs text-muted-foreground">{fill(t.checkoutManualHint, { store: localizedStore(t, manualPart.storeName) })}</p>}
        <ul className="overflow-hidden rounded-2xl border border-border/70 bg-card divide-y divide-border/60">
          {newestFirst(cart.items).map(item => {
            const line = lines.get(item.id);
            return (
              <CartItemRow key={item.id} item={item} line={line} basketComplete={Boolean(basket)} isSplit={isSplit}
                missingReason={missingItems.get(item.id)} manual={Boolean(manualPart && line?.storeKey === manualPart.storeKey)}
                revision={cart.revision} busy={busy} onEdit={editItem} onAsk={onAsk} />
            );
          })}
        </ul>
      </section>

      {unassignedMissingItems.length > 0 && (
        <Notice tone="warning" icon={AlertTriangle} title={t.missingEverywhereTitle}>
          {unassignedMissingItems.map(item => (
            <p key={`${item.itemId}-${item.product}`} className="text-xs text-foreground/75">
              <bdi className="font-semibold text-foreground"><MixedText text={item.product} /></bdi>: {t.lang === 'en' ? item.reason : t.itemUnavailable}
            </p>
          ))}
        </Notice>
      )}

      <details className="group rounded-2xl border border-border/70">
        <CartOptionsSummary label={t.cartMoreOptions} />
        <div className="space-y-4 px-4 pb-4">
          <div className="flex flex-wrap gap-2">
            <UndoButton cart={cart} busy={busy} onEdit={onEdit} />
            {basket && onAsk && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onAsk(t.checkPromotions)}>{t.checkPromotions}</Button>
            )}
          </div>
          {checkoutParts.filter(part => isStoreRetailer(part.retailer) && basket?.lines.some(line => line.storeKey === part.storeKey && line.products.length)).map(part => (
            <RecordPurchase key={part.storeKey} storeKey={part.storeKey} revision={cart.revision} busy={busy}
              storeLabel={basket?.isSplit ? localizedStore(t, part.storeName) : undefined} />
          ))}
          <RemovedItems cart={cart} busy={busy} onEdit={onEdit} />
          <RetailerCartLinks />

          <div className="border-t border-border/70 pt-3">
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onClick={() => { if (window.confirm(t.clearConfirm)) onEdit({ op: 'clear' }); }}
            >
              <Trash2 />{t.clear}
            </Button>
          </div>
        </div>
      </details>
    </div>
  );
}
