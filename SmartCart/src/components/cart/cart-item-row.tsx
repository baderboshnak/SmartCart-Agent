'use client';

import { useContext, useId, useState } from 'react';
import { ProductPhoto } from '@/components/cart/product-photo';
import { QuantityStepper } from '@/components/cart/quantity-stepper';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { ItemSubstitutes } from '@/components/cart/substitute-picker';
import { Check, ChevronDown, ExternalLink, Heart, Lock, Package, Pencil, Trash2, UserCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ramiLevySearchUrl, shufersalSearchUrl } from '@/lib/checkout/links';
import { checkoutBarcode } from '@/lib/checkout/types';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { CheckoutSyncContext } from '@/lib/client/checkout-sync';
import { useSupplierProducts } from '@/lib/client/use-supplier-products';
import { MixedText } from '@/components/ui/mixed-text';
import { fill, formatIls, friendlyAmount, saleEnd } from '@/lib/client/format';
import { productEmoji } from '@/lib/client/product-emoji';
import { localizedQuantity, localizedStore, useMessages } from '@/lib/i18n/locale';
import type { QuantityUnit } from '@/lib/shared/types';
import { editableQuantityUnit, parseQuantityEdit, quantityEditorUnits, type EditedQuantity } from '@/lib/shopping/quantity-units';
import { cn } from '@/lib/utils';

type Item = CartView['items'][number];
type Line = NonNullable<CartView['basket']>['lines'][number];

function findCheckoutProduct<T extends { productCode: string | null; name: string }>(
  entries: T[], product: Line['products'][number]
): T | undefined {
  const barcode = product.isWeighted ? '' : checkoutBarcode(product.productId.split(':').at(-1));
  return (barcode ? entries.find(entry => checkoutBarcode(entry.productCode) === barcode) : undefined) ??
    entries.find(entry => !entry.productCode && entry.name === product.name);
}

function QuantityEditor({ item, countedPackCount, onSave, onCancel, busy }: {
  item: Item;
  countedPackCount?: number;
  onSave: (quantity: EditedQuantity) => void;
  onCancel: () => void;
  busy: boolean;
}) {
  const t = useMessages();
  const options = item.quantityUnits ?? quantityEditorUnits(item);
  const savedUnit = editableQuantityUnit(item.quantity.unit);
  const fallbackUnit = options.includes('pack') ? 'pack' : options[0] ?? 'pack';
  const startingUnit = savedUnit && options.includes(savedUnit) ? savedUnit : fallbackUnit;
  const [amount, setAmount] = useState(String(item.quantity.amount || 1));
  const [maximum, setMaximum] = useState(item.quantity.maxAmount?.toString() ?? '');
  const [selectedUnit, setUnit] = useState<QuantityUnit>(startingUnit);
  const unit = options.includes(selectedUnit) ? selectedUnit : startingUnit;
  const quantity = parseQuantityEdit(amount, maximum, unit);
  return (
    <form
      className="flex flex-wrap items-center gap-2 rounded-xl bg-surface p-2.5"
      onSubmit={event => {
        event.preventDefault();
        if (quantity && !busy) onSave(quantity);
      }}
    >
      <Input
        aria-label={t.amount}
        type="number"
        inputMode="decimal"
        min="0"
        step={unit === 'pack' ? 1 : 'any'}
        value={unit === 'unspecified' ? '' : amount}
        disabled={unit === 'unspecified'}
        onChange={event => setAmount(event.target.value)}
        className="h-9 w-24"
        autoFocus
      />
      <select
        aria-label={t.unit}
        value={unit}
        onChange={event => setUnit(event.target.value as QuantityUnit)}
        className="h-9 rounded-lg border border-input bg-card px-2.5 text-sm shadow-soft outline-none focus-visible:border-primary/50 focus-visible:ring-4 focus-visible:ring-ring/20"
      >
        {options.map(option => (
          <option key={option} value={option}>
            {option === 'pack' ? t.storePackages : option === 'units' && countedPackCount !== undefined ? t.individualItems :
              option === 'unspecified' ? t.onePackage : t.units[option]}
          </option>
        ))}
      </select>
      {unit !== 'unspecified' && (
        <label className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {t.maximumAmount}
          <Input type="number" inputMode="decimal" min="0" step={unit === 'pack' ? 1 : 'any'}
            value={maximum} onChange={event => setMaximum(event.target.value)} className="h-9 w-24" />
        </label>
      )}
      <Button type="submit" size="sm" disabled={!quantity || busy}><Check />{t.save}</Button>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>{t.cancel}</Button>
    </form>
  );
}

/** A tag the customer can tap to switch between "must have" and "nice to have", or remove. */
function Tag({ value, kind, state, busy, onToggle, onRemove }: {
  value: string;
  kind: 'must' | 'nice';
  state?: 'met' | 'missed';
  busy: boolean;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const t = useMessages();
  const Icon = kind === 'must' ? Lock : Heart;
  return (
    <span
      className={cn(
        'inline-flex items-center overflow-hidden rounded-full border text-[0.8rem] font-semibold transition',
        kind === 'must' && 'border-primary/25 bg-primary/8 text-primary',
        kind === 'nice' && state === 'met' && 'border-success/25 bg-success-soft text-success',
        kind === 'nice' && state === 'missed' && 'border-warning/40 bg-warning-soft text-gold-foreground',
        kind === 'nice' && !state && 'border-border bg-muted text-muted-foreground'
      )}
    >
      <button type="button" disabled={busy} title={t.toggleHint} onClick={onToggle} className="flex items-center gap-1 py-1 ps-2.5 pe-1 transition hover:bg-black/5 disabled:opacity-60">
        <Icon className="size-3" aria-hidden />
        <span className="sr-only">{kind === 'must' ? t.mustHave : t.niceToHave}:</span>
        <bdi><MixedText text={value} /></bdi>
        {state === 'met' && <><Check className="size-3" strokeWidth={3} aria-hidden /><span className="sr-only">({t.wishMet})</span></>}
        {/* In words: a second ✕ would look like the remove button next to it. */}
        {state === 'missed' && <span className="font-medium">· {t.wishMissed}</span>}
      </button>
      <button
        type="button"
        disabled={busy}
        aria-label={fill(t.removeTag, { value })}
        onClick={onRemove}
        className="py-1 ps-1 pe-2 opacity-55 transition hover:opacity-100 disabled:opacity-40"
      >
        <X className="size-3" />
      </button>
    </span>
  );
}

/** One product: what was asked for, what the store sells for it, the price and the amount. The rest opens on request. */
export function CartItemRow({ item, line, basketComplete, isSplit, manual, revision, busy, updating, onEdit, onAsk }: {
  item: Item;
  line: Line | undefined;
  basketComplete: boolean;
  /** The basket is split between stores: show which store this line comes from. */
  isSplit: boolean;
  manual: boolean;
  revision: number;
  busy: boolean;
  /** `line` belongs to the last priced basket, which edits have changed since. */
  updating: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const dimmed = cn('transition-opacity', updating && 'opacity-45');
  const orderedProducts = line?.products ?? [];
  const fixedPackages = orderedProducts.length > 0 && orderedProducts.every(product => !product.isWeighted && product.packageCount > 0);
  const countedPackCount = fixedPackages && orderedProducts.every(product => (product.unitsPerPackage ?? 0) > 1)
    ? orderedProducts.reduce((sum, product) => sum + product.packageCount, 0) : undefined;
  const packageText = (product: Line['products'][number]) =>
    `${product.packageCount} × ${localizedQuantity(t, friendlyAmount(product.packageLabel))}`;
  const checkout = useContext(CheckoutSyncContext);
  const linkEntry = line ? checkout?.productLinks[line.storeKey] : undefined;
  const links = linkEntry?.revision === revision ? linkEntry.links : [];
  const order = line ? checkout?.orders[line.storeKey] : undefined;
  const transfers = order?.revision === revision && order.state === 'saved' ? order.transfer.lines : [];
  const supplier = useSupplierProducts(line?.products.map(product => product.productId) ?? []);
  const wishState = (value: string) => line?.preferencesSatisfied.includes(value) ? 'met' as const
    : line?.preferencesMissed.includes(value) ? 'missed' as const : undefined;
  const saleText = ({ quantity, totalIls, endsAt }: NonNullable<Line['products'][number]['sale']>) => {
    const until = saleEnd(endsAt, t.lang);
    return [
      quantity && totalIls ? fill(t.saleDeal, { count: quantity, price: formatIls(totalIls, t.lang) }) : t.salePrice,
      ...(until ? [fill(t.saleUntil, { date: until })] : [])
    ].join(' · ');
  };
  const toggle = (value: string) => void onEdit({ op: 'toggle_constraint', itemId: item.id, value });
  const removeTag = (value: string) => void onEdit({ op: 'remove_constraint', itemId: item.id, value });

  const products = line?.products.map(product => {
    const supplierProduct = supplier[product.productId];
    const name = supplierProduct?.name ?? product.name;
    const link = findCheckoutProduct(links, product);
    const transfer = findCheckoutProduct(transfers, product);
    const unconfirmed = transfer && transfer.status !== 'ADDED' ? transfer : null;
    const unavailable = transfer?.status === 'NOT_FOUND_ONLINE' ||
      Boolean(link?.productCode && !link.availableOnline && !link.lookupFailed);
    const offer = supplierProduct?.offer;
    const search = line.storeKey.startsWith('shufersal:') ? shufersalSearchUrl :
      line.storeKey.startsWith('rami_levy:') ? ramiLevySearchUrl : undefined;
    const href = unconfirmed?.url ?? link?.url ?? supplierProduct?.url ?? (manual ? search?.(product.name) : undefined);
    let note: string | null = null;
    if (unavailable) {
      note = t.checkoutItemUnavailable;
    } else if (product.isWeighted && (manual || unconfirmed)) {
      note = t.checkoutAddWeight;
    } else if (unconfirmed?.status === 'STOCK_UNCONFIRMED') {
      note = t.checkoutStockUnconfirmed;
    } else if (unconfirmed) {
      if (unconfirmed.savedQuantity !== undefined) {
        note = fill(t.savedQuantity, { saved: unconfirmed.savedQuantity, requested: unconfirmed.packageCount });
      } else {
        const fallback = unconfirmed.productCode === null ? t.missingCode : t.unconfirmedQuantity;
        note = (t.lang === 'en' && unconfirmed.detail) || fallback;
      }
    } else if (offer?.stock === 'outOfStock') {
      note = t.onlineOutOfStock;
    } else if (product.isWeighted) {
      note = t.weighedEstimate;
    }
    return { product, name, imageUrl: supplierProduct?.imageUrl, offer, href, note, unavailable, unconfirmed };
  }) ?? [];
  const thumbnail = products.find(product => product.imageUrl) ?? products[0];

  const attention = products.some(product => product.unavailable) ? t.checkoutItemUnavailable
    : products.some(product => product.unconfirmed) ? t.checkoutReviewItem
      : products.some(product => product.offer?.stock === 'outOfStock') ? t.onlineOutOfStock : null;

  const outOfStock = products.some(product => product.unavailable || product.offer?.stock === 'outOfStock');
  const substitutes = (
    <ItemSubstitutes
      target={{ itemId: item.id, product: item.product, picked: item.picked, originalProduct: item.originalProduct }}
      revision={revision}
      busy={busy || updating}
      onEdit={onEdit}
      onAsk={onAsk}
      storeKey={line?.storeKey}
      outOfStock={outOfStock}
    />
  );

  const productDetails = line && products.length > 0 ? (
    <div className="mt-3 space-y-2.5 rounded-xl bg-surface p-3">
      {products.map(({ product, name, offer, href, note }) => {
        const sameName = products.length === 1 && name.trim().toLowerCase() === item.product.trim().toLowerCase();
        return (
          <div key={product.productId} className="flex items-start gap-2.5">
            <div className="min-w-0 flex-1">
              {href ? (
                <RetailerCartLink href={href} aria-label={sameName ? `${t.substituteOnStoreSite} · ${name}` : undefined}
                  className="text-sm font-medium text-primary underline-offset-2 hover:underline">
                  {sameName ? t.substituteOnStoreSite : <bdi><MixedText text={name} /></bdi>}
                  <ExternalLink className="ms-1 inline size-3 align-baseline" />
                </RetailerCartLink>
              ) : !sameName && <span className="block text-sm font-medium"><bdi><MixedText text={name} /></bdi></span>}
              <p className="mt-0.5 text-sm text-muted-foreground tabular-nums">
                {product.isWeighted
                  ? <>≈ {localizedQuantity(t, product.packageLabel)} · {formatIls(product.unitPriceIls, t.lang)} / {localizedQuantity(t, product.priceReferenceLabel ?? '1 kg')}</>
                  : <>{product.packageCount} × {localizedQuantity(t, product.packageLabel)}{product.packageCount > 1 && <> · {formatIls(product.unitPriceIls, t.lang)} {t.each}</>}</>}
              </p>
              {product.sale && <p className="mt-0.5 text-sm font-medium text-success">{saleText(product.sale)}</p>}
              {note
                ? <p className="mt-0.5 text-sm font-medium text-gold-foreground">{note}</p>
                : offer?.priceIls != null && offer.priceIls !== product.unitPriceIls && !product.isWeighted && (
                  <p className="mt-0.5 text-sm text-muted-foreground">{t.onlinePrice} · {formatIls(offer.priceIls, t.lang)} {t.each}</p>
                )}
            </div>
            {products.length > 1 && <span className="shrink-0 text-sm font-semibold tabular-nums">{formatIls(product.linePriceIls, t.lang)}</span>}
          </div>
        );
      })}
      {line.overbuyLabel && (
        <p className="flex items-start gap-1.5 border-t border-border/60 pt-2.5 text-sm text-muted-foreground">
          <Package className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {fill(t.youGet, { purchased: localizedQuantity(t, friendlyAmount(line.purchasedLabel)) })}
            {' · '}{fill(t.extra, { amount: localizedQuantity(t, friendlyAmount(line.overbuyLabel.replace(/^\+/u, ''))) })}
          </span>
        </p>
      )}
    </div>
  ) : null;

  return (
    <li className="p-3.5">
      <div className="flex gap-3.5">
        <ProductPhoto productId={thumbnail?.product.productId} name={thumbnail?.name ?? item.product}
          src={thumbnail?.imageUrl ?? undefined} className="size-14 sm:size-16"
          fallback={<span aria-hidden className="text-3xl">{productEmoji(item.product)}</span>} />
        <div className="min-w-0 flex-1 space-y-2.5">
          {/* A larger target for the same thing as the details button. */}
          <div className="cursor-pointer" onClick={() => setOpen(current => !current)}>
            <div className="flex items-start justify-between gap-3">
              <p className="min-w-0 text-base leading-snug font-semibold"><bdi><MixedText text={item.product} /></bdi></p>
              <p className="shrink-0 text-end leading-snug">
                {line ? (
                  <span className={cn('block text-base font-semibold tabular-nums', dimmed)}>
                    {formatIls(line.totalPriceIls, t.lang)}
                    {line.regularPriceIls !== undefined && (
                      <s className="block text-sm font-normal text-muted-foreground"><span className="sr-only">{t.regularPrice} </span>{formatIls(line.regularPriceIls, t.lang)}</s>
                    )}
                  </span>
                ) : basketComplete && item.alternativeGroup ? <span className="text-sm text-muted-foreground">{t.alternativeNotChosen}</span>
                    : <span className="text-base text-muted-foreground">—</span>}
              </p>
            </div>
            {products.map(({ product, name }) => (
              <p key={product.productId} className={cn('mt-0.5 text-sm leading-snug text-muted-foreground', dimmed)}>
                {product.isWeighted ? `≈ ${localizedQuantity(t, friendlyAmount(product.packageLabel))}` : packageText(product)} · <bdi><MixedText text={name} /></bdi>
              </p>
            ))}
            {isSplit && line && <p className="text-sm font-medium">{localizedStore(t, line.storeName)}</p>}
            {attention && <p className="text-sm font-medium text-gold-foreground">{attention}</p>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-2">
            <QuantityStepper item={item} packageStep={line?.packageStep} busy={busy} onEdit={onEdit} />
            {outOfStock && substitutes}
            <Button variant="ghost" className="-me-1.5 gap-1 px-1.5 font-medium text-muted-foreground" aria-expanded={open} aria-controls={detailsId}
              onClick={() => setOpen(current => !current)}>
              {t.details}<ChevronDown className={cn('transition-transform', open && 'rotate-180')} aria-hidden />
            </Button>
          </div>
        </div>
      </div>
      {manual && productDetails}
      <div id={detailsId} hidden={!open} className="mt-3 space-y-3">
        {item.picked && (
          <p className="inline-flex items-center gap-1.5 rounded-full bg-primary/8 px-2.5 py-1 text-sm font-semibold text-primary">
            <UserCheck className="size-4" />{item.originalProduct ? fill(t.pickedInsteadOf, { product: item.originalProduct }) : t.pickedByYou}
          </p>
        )}
        {item.origin.type === 'RECIPE' && (
          <p className="text-sm text-muted-foreground">
            {!item.origin.moveIn && t.recipe + ' '}<bdi><MixedText text={item.origin.dish} /></bdi>
          </p>
        )}
        {item.servingGroup && (
          <p className="text-sm text-muted-foreground">{t[item.servingGroup]}{item.mealUses?.length
            ? <> · <bdi><MixedText text={item.mealUses.join(' · ')} /></bdi></> : null}</p>
        )}
        {!item.servingGroup && item.mealUses && item.mealUses.length > 1 && (
          <p className="text-sm text-muted-foreground">{t.sharedAcrossMeals} <bdi><MixedText text={item.mealUses.join(' · ')} /></bdi></p>
        )}
        {(item.requirements.length > 0 || item.preferences.length > 0) && (
          <div className="flex flex-wrap gap-1.5">
            {item.requirements.map(value => (
              <Tag key={`r-${value}`} value={value} kind="must" busy={busy} onToggle={() => toggle(value)} onRemove={() => removeTag(value)} />
            ))}
            {item.preferences.map(value => (
              <Tag
                key={`p-${value}`}
                value={value}
                kind="nice"
                state={wishState(value)}
                busy={busy}
                onToggle={() => toggle(value)}
                onRemove={() => removeTag(value)}
              />
            ))}
          </div>
        )}
        {!manual && productDetails}
        {editing && (
          <QuantityEditor item={item} countedPackCount={countedPackCount} busy={busy} onCancel={() => setEditing(false)}
            onSave={quantity => {
              setEditing(false);
              void onEdit({ op: 'set_quantity', itemId: item.id, quantity });
            }} />
        )}
        <div className="flex flex-wrap gap-2">
          {!outOfStock && substitutes}
          {!editing && <Button variant="outline" disabled={busy} onClick={() => setEditing(true)}><Pencil />{t.changeAmount}</Button>}
          <Button variant="outline" disabled={busy}
            className="hover:border-destructive/45 hover:bg-destructive/10 hover:text-destructive"
            onClick={() => void onEdit({ op: 'remove_item', itemId: item.id })}>
            <Trash2 />{t.remove}
          </Button>
        </div>
      </div>
    </li>
  );
}
