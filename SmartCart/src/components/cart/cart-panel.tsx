'use client';

import {
  AlertTriangle, ExternalLink, Info, Loader2, RefreshCw, ShieldAlert, ShoppingBasket, Split, Store, Tags, Trash2
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Money } from '@/components/ui/money';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { CartItemRow } from '@/components/cart/cart-item-row';
import { basketsToCompare, preferencesExtraIls } from '@/lib/client/basket-choices';
import { newestFirst } from '@/lib/client/cart-order';
import { RecentRemoval, RecordPurchase, RemovedItems, UndoButton } from '@/components/cart/cart-history';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { PartTransfer } from '@/components/cart/basket-transfer';
import { StoreCheckout } from '@/components/cart/store-checkout';
import { MixedText } from '@/components/ui/mixed-text';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import { isStoreRetailer } from '@/lib/checkout/types';
import { retailerCartUrl } from '@/lib/checkout/wizstore-retailers';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill, formatExtraIls, formatIls } from '@/lib/client/format';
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

function BasketSummary({ cart, basket, busy, updating, onAsk }: {
  cart: CartView;
  basket: Basket;
  busy: boolean;
  updating: boolean;
  onAsk?: (text: string) => void;
}) {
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
        <div className="shrink-0 text-end" aria-busy={updating}>
          <p className="text-xs text-muted-foreground">{updating ? t.updatingPrices : t.basketEstimate}</p>
          <p className={cn('font-display text-[1.65rem] leading-tight font-semibold text-gold transition-opacity', updating && 'opacity-45')}><Money value={basket.totalPriceIls} /></p>
        </div>
      </div>
      {cart.selectedStoreUnavailable && <p className="mt-2 text-xs text-muted-foreground">{t.selectedStoreUnavailable}</p>}
      {onAsk && (
        <div className="mt-3 border-t border-border/70 pt-3">
          <Button size="sm" variant="outline" className="min-h-9" disabled={busy} onClick={() => onAsk(t.checkPromotions)}>
            <Tags aria-hidden />{t.checkPromotions}
          </Button>
        </div>
      )}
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
      <p className="text-xs font-medium text-muted-foreground">{t.basketChoiceLabel}</p>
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
              <span className={cn('flex flex-wrap items-baseline gap-x-1.5 tabular-nums transition-opacity', updating && 'opacity-45')}>
                {choice ? <Money value={choice.totalPriceIls} /> : choice === null ? t.basketChoiceUnavailable : '—'}
                {mode === 'preferences-first' && extraIls > 0 && <bdi className="font-normal text-muted-foreground">{formatExtraIls(extraIls, t.lang)}</bdi>}
              </span>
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
          <Button size="sm" variant="outline" disabled={busy || updating} onClick={() => void onEdit({ op: 'recalculate' })}>{t.recalculate}</Button>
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
    <section className="space-y-3 rounded-2xl border border-border/70 bg-card p-4">
      <div className="space-y-1">
        <h3 className="font-semibold">{t.retailerCarts}</h3>
        <p className="text-xs text-muted-foreground">{t.retailerCartsHelp}</p>
      </div>
      <ul className="grid gap-2">
        {PRODUCTION_STORES.map(storeKey => {
          const retailer = storeKey.split(':')[0]!;
          const url = retailerCartUrl(retailer);
          return url && (
            <li key={retailer}>
              <Button asChild variant="outline" className="h-auto min-h-11 w-full justify-between py-2 text-start whitespace-normal">
                <RetailerCartLink href={url}>
                  <span>{fill(t.retailerViewCart, { store: retailerNames[retailer] ?? retailer })}</span>
                  <ExternalLink className="text-muted-foreground" aria-hidden />
                </RetailerCartLink>
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function CartPanel({ cart, busy, updating, onEdit: saveEdit, onAsk }: {
  cart: CartView | null;
  busy: boolean;
  /** Edits are being saved and priced: prices are dimmed, and actions on the priced basket wait. */
  updating: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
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
        <EmptyCart />
        {recentRemoval}
        <UndoButton cart={cart} busy={busy} onEdit={onEdit} />
        <RemovedItems cart={cart} busy={busy} onEdit={onEdit} />
        <RetailerCartLinks />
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
  for (const item of selectedStore?.missingItems ?? []) if (item.itemId) missingItems.set(item.itemId, t.itemUnavailable);
  for (const item of cart.missingItems) if (item.itemId) missingItems.set(item.itemId, t.missingEverywhereTitle);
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
    <div className="space-y-4">
      {recentRemoval}
      {basket && <BasketSummary cart={cart} basket={basket} busy={busy} updating={updating} onAsk={onAsk} />}

      {updating && !basket && cart.status !== 'NO_COMPLETE_BASKET' && (
        <p className="flex items-center gap-2 rounded-2xl border border-border/70 bg-card px-4 py-3.5 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden />{t.updatingPrices}
        </p>
      )}

      {!updating && cart.status === 'NEEDS_CALCULATION' && (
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
              <StoreSubstitutes storeKey={selectedStore.storeKey} items={selectedStore.missingItems} cartItems={cart.items} revision={cart.revision} busy={locked} onEdit={onEdit} onAsk={onAsk} />
            </>
          )}
        </Notice>
      )}

      {!updating && cart.status === 'VERIFICATION_FAILED' && (
        <Notice tone="danger" icon={ShieldAlert} title={t.verificationFailedTitle}>
          <p className="text-foreground/75">{t.verificationFailed}</p>
          <Button size="sm" variant="outline" className="mt-1" disabled={busy} onClick={recalculate}><RefreshCw />{t.recalculate}</Button>
        </Notice>
      )}

      {checkoutParts.map(part => {
        const supportsStoreCheckout = isStoreRetailer(part.retailer);
        if (!part.basketLink && !supportsStoreCheckout) return null;
        const orderLines = basket?.lines.filter(line => line.storeKey === part.storeKey) ?? [];
        return (
          <div key={part.storeKey} className="space-y-2 empty:hidden">
            {part.basketLink ? (
              <PartTransfer cart={cart} part={part} busy={locked} onEdit={onEdit} onAsk={onAsk} />
            ) : (
              <StoreCheckout storeKey={part.storeKey} storeName={part.storeName} revision={cart.revision} disabled={locked}
                lines={orderLines} cartItems={cart.items}
                onEdit={onEdit} onAsk={onAsk} isSplit={isSplit}
                manual={manualPart?.storeKey === part.storeKey} onToggleManual={() => toggleProductLinks(part.storeKey)} />
            )}
            {orderLines.some(line => line.products.length > 0) && (
              <RecordPurchase storeKey={part.storeKey} revision={cart.revision} busy={locked}
                storeLabel={isSplit ? localizedStore(t, part.storeName) : undefined} />
            )}
          </div>
        );
      })}

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 ref={itemsHeading} tabIndex={-1} className="text-sm font-semibold">{t.itemsTitle}</h3>
          <div className="flex flex-wrap items-center gap-2">
            <UndoButton cart={cart} busy={busy} onEdit={onEdit} />
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              disabled={busy}
              onClick={() => { if (window.confirm(t.clearConfirm)) void onEdit({ op: 'clear' }); }}
            >
              <Trash2 aria-hidden />{t.clear}
            </Button>
          </div>
        </div>
        <BasketChoices cart={cart} busy={busy} updating={updating} onEdit={onEdit} />
        {manualPart && <p role="status" className="text-xs text-muted-foreground">{fill(t.checkoutManualHint, { store: localizedStore(t, manualPart.storeName) })}</p>}
        <ul className="overflow-hidden rounded-2xl border border-border/70 bg-card divide-y divide-border/60">
          {newestFirst(cart.items).map(item => {
            const line = lines.get(item.id);
            return (
              <CartItemRow key={item.id} item={item} line={line} basketComplete={Boolean(basket)} isSplit={isSplit}
                missingReason={missingItems.get(item.id)} manual={Boolean(manualPart && line?.storeKey === manualPart.storeKey)}
                revision={cart.revision} busy={busy} updating={updating} onEdit={onEdit} onAsk={onAsk} />
            );
          })}
        </ul>
      </section>

      {unassignedMissingItems.length > 0 && (
        <Notice tone="warning" icon={AlertTriangle} title={t.missingEverywhereTitle}>
          {unassignedMissingItems.map(item => (
            <p key={item.product}><bdi><MixedText text={item.product} /></bdi></p>
          ))}
        </Notice>
      )}

      <RemovedItems cart={cart} busy={busy} onEdit={onEdit} />
      <RetailerCartLinks />
    </div>
  );
}
