'use client';

import { useState } from 'react';
import { ProductPhoto } from '@/components/cart/product-photo';
import { ItemSubstitutes } from '@/components/cart/substitute-picker';
import { Check, ExternalLink, Heart, Lock, Package, Pencil, Store, Trash2, UserCheck, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { useSupplierProducts } from '@/lib/client/use-supplier-products';
import { MixedText } from '@/components/ui/mixed-text';
import { fill, formatIls, friendlyAmount } from '@/lib/client/format';
import { productEmoji } from '@/lib/client/product-emoji';
import { localizedQuantity, localizedStore, useMessages } from '@/lib/i18n/locale';
import { QUANTITY_UNITS, type QuantityUnit } from '@/lib/shared/types';
import { cn } from '@/lib/utils';

type Item = CartView['items'][number];
type Line = NonNullable<CartView['basket']>['lines'][number];


function QuantityEditor({ item, onSave, onCancel, busy }: { item: Item; onSave: (amount: number, unit: QuantityUnit) => void; onCancel: () => void; busy: boolean }) {
  const t = useMessages();
  const [amount, setAmount] = useState(String(item.quantity.amount || 1));
  const [unit, setUnit] = useState<QuantityUnit>(() =>
    QUANTITY_UNITS.find(option => option !== 'unspecified' && option === item.quantity.unit) ?? 'pack'
  );
  const numeric = Number(amount);
  const valid = unit === 'unspecified' || (Number.isFinite(numeric) && numeric > 0);
  return (
    <form
      className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-surface p-2.5"
      onSubmit={event => {
        event.preventDefault();
        if (valid) onSave(unit === 'unspecified' ? 0 : numeric, unit);
      }}
    >
      <Input
        aria-label={t.amount}
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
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
        {QUANTITY_UNITS.map(option => (
          <option key={option} value={option}>
            {option === 'unspecified' ? t.onePackage : t.units[option]}
          </option>
        ))}
      </select>
      <Button type="submit" size="sm" disabled={!valid || busy}><Check />{t.save}</Button>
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
        {state === 'missed' && <><X className="size-3" strokeWidth={3} aria-hidden /><span className="sr-only">({t.wishMissed})</span></>}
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

export function CartItemRow({ item, line, basketComplete, isSplit, revision, busy, onEdit, onAsk }: {
  item: Item;
  line: Line | undefined;
  basketComplete: boolean;
  /** The basket is split between stores: show which store this line comes from. */
  isSplit: boolean;
  revision: number;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const [editing, setEditing] = useState(false);
  const supplier = useSupplierProducts(line?.products.map(product => product.productId) ?? []);
  const satisfied = new Set(line?.preferencesSatisfied ?? []);
  const toggle = (value: string) => void onEdit({ op: 'toggle_constraint', itemId: item.id, value });
  const removeTag = (value: string) => void onEdit({ op: 'remove_constraint', itemId: item.id, value });

  return (
    <li className="rounded-3xl border border-border/70 bg-card p-5 shadow-soft transition-shadow duration-200 hover:shadow-lift">
      <div className="flex items-start gap-3">
        <span aria-hidden className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-surface text-2xl leading-none">
          {productEmoji(item.product)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 pt-0.5">
              <p dir="auto" className="text-[1.05rem] leading-snug font-semibold"><MixedText text={item.product} /></p>
              {item.picked && (
                <p className="mt-1 inline-flex items-center gap-1 rounded-full bg-primary/8 px-2 py-0.5 text-[0.72rem] font-semibold text-primary">
                  <UserCheck className="size-3" />{item.originalProduct ? fill(t.pickedInsteadOf, { product: item.originalProduct }) : t.pickedByYou}
                </p>
              )}
            </div>
            <div className="shrink-0 pt-0.5 text-end">
              {line ? <p className="text-[1.05rem] font-semibold tabular-nums">{formatIls(line.totalPriceIls, t.lang)}</p>
                : basketComplete && item.alternativeGroup ? <Badge variant="outline">{t.alternativeNotChosen}</Badge>
                  : <span className="text-sm text-muted-foreground">—</span>}
            </div>
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {localizedQuantity(t, item.quantityLabel)}
            {item.origin.type === 'RECIPE' && <> · {!item.origin.moveIn && t.recipe + ' '}<bdi><MixedText text={item.origin.dish} /></bdi></>}
          </p>
          {item.servingGroup && (
            <p className="mt-1 text-xs text-muted-foreground">{t[item.servingGroup]}{item.mealUses?.length
              ? <> · <bdi><MixedText text={item.mealUses.join(' · ')} /></bdi></> : null}</p>
          )}
          {!item.servingGroup && item.mealUses && item.mealUses.length > 1 && (
            <p className="mt-1 text-xs text-muted-foreground">{t.sharedAcrossMeals} <bdi><MixedText text={item.mealUses.join(' · ')} /></bdi></p>
          )}
          {(item.requirements.length > 0 || item.preferences.length > 0) && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {item.requirements.map(value => (
                <Tag key={`r-${value}`} value={value} kind="must" busy={busy} onToggle={() => toggle(value)} onRemove={() => removeTag(value)} />
              ))}
              {item.preferences.map(value => (
                <Tag
                  key={`p-${value}`}
                  value={value}
                  kind="nice"
                  state={line ? (satisfied.has(value) ? 'met' : 'missed') : undefined}
                  busy={busy}
                  onToggle={() => toggle(value)}
                  onRemove={() => removeTag(value)}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {line && (
        <div className="mt-4 space-y-2.5 rounded-2xl bg-surface p-3.5">
          {isSplit && (
            <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"><Store className="size-3.5" />{localizedStore(t, line.storeName)}</p>
          )}
          {line.products.map(product => {
            const info = supplier[product.productId];
            const name = info?.name ?? product.name;
            const offer = info?.offer;
            return (
            <div key={product.productId} className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <ProductPhoto productId={product.productId} name={name} src={info?.imageUrl ?? null} className="size-14" />
                <div className="min-w-0">
                  <p dir="auto" className="line-clamp-2 text-start text-[0.95rem] font-medium" title={name}>
                    {info?.url ? (
                      <a href={info.url} target="_blank" rel="noopener noreferrer" className="hover:underline"><MixedText text={name} /><ExternalLink className="ms-1 inline size-3 align-baseline opacity-60" /></a>
                    ) : <MixedText text={name} />}
                  </p>
                  {offer?.stock === 'outOfStock'
                    ? <p className="mt-0.5 text-xs font-medium text-gold-foreground">{t.onlineOutOfStock}</p>
                    : offer?.priceIls != null && !product.isWeighted && <p className="mt-0.5 text-xs font-medium text-primary">{t.onlinePrice} · {formatIls(offer.priceIls, t.lang)} {t.each}</p>}
                  {product.isWeighted ? (
                    <>
                      <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                        ≈ {localizedQuantity(t, product.packageLabel)} · {formatIls(product.unitPriceIls, t.lang)} / {localizedQuantity(t, product.priceReferenceLabel ?? '1 kg')}
                      </p>
                      <p className="mt-0.5 text-xs font-medium text-gold-foreground">{t.weighedEstimate}</p>
                    </>
                  ) : (
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {product.packageCount} × {localizedQuantity(t, product.packageLabel)} · {formatIls(product.unitPriceIls, t.lang)} {t.each}
                    </p>
                  )}
                </div>
              </div>
              <span className="shrink-0 text-sm font-semibold text-foreground/80 tabular-nums">{formatIls(product.linePriceIls, t.lang)}</span>
            </div>
            );
          })}
          <p className="flex items-start gap-1.5 border-t border-border/60 pt-2.5 text-[0.8rem] text-muted-foreground">
            <Package className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>
              {fill(t.youGet, { purchased: localizedQuantity(t, friendlyAmount(line.purchasedLabel)) })}
              {line.overbuyLabel && <> · {fill(t.extra, { amount: localizedQuantity(t, friendlyAmount(line.overbuyLabel.replace(/^\+/u, ''))) })}</>}
            </span>
          </p>
        </div>
      )}

      {editing ? (
        <QuantityEditor
          item={item}
          busy={busy}
          onCancel={() => setEditing(false)}
          onSave={(amount, unit) => {
            setEditing(false);
            void onEdit({ op: 'set_quantity', itemId: item.id, quantity: { amount, unit } });
          }}
        />
      ) : (
        <div className="mt-2.5 flex flex-wrap justify-end gap-1">
          <ItemSubstitutes
            target={{ itemId: item.id, product: item.product, picked: item.picked, originalProduct: item.originalProduct }}
            revision={revision}
            busy={busy}
            onEdit={onEdit}
            onAsk={onAsk}
            storeKey={line?.storeKey}
          />
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}><Pencil />{t.changeAmount}</Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
            onClick={() => void onEdit({ op: 'remove_item', itemId: item.id })}
          >
            <Trash2 />{t.remove}
          </Button>
        </div>
      )}
    </li>
  );
}
