'use client';

import { Check, Store } from 'lucide-react';
import { Fragment, useState } from 'react';
import { SubstituteDialog } from '@/components/cart/substitute-picker';
import { Button } from '@/components/ui/button';
import { MAX_COMPARED_STORES, PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import { RETAILER_LABELS, type RetailerLabelKey } from '@/lib/catalog/retailer-labels';
import type { CartEditHandler } from '@/lib/client/api';
import { fill } from '@/lib/client/format';
import { useMessages } from '@/lib/i18n/locale';
import type { Messages } from '@/lib/i18n/messages';
import { cn } from '@/lib/utils';

function chainName(t: Messages, storeKey: string): string {
  const retailer = storeKey.split(':')[0]!;
  return retailer in RETAILER_LABELS ? t.retailerNames[retailer as RetailerLabelKey] : retailer;
}

/** The offered stores as large toggles. Nothing changes until the customer confirms. */
function StoreChoices({ storeKeys, busy, onSave }: { storeKeys: string[]; busy: boolean; onSave: (storeKeys: string[]) => void }) {
  const t = useMessages();
  const [chosen, setChosen] = useState(storeKeys);
  const full = chosen.length >= MAX_COMPARED_STORES;
  const changed = chosen.length !== storeKeys.length || chosen.some(key => !storeKeys.includes(key));
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <fieldset className="grid grid-cols-2 gap-2.5">
          <legend className="sr-only">{t.chooseStoresTitle}</legend>
          {PRODUCTION_STORES.map(storeKey => {
            const selected = chosen.includes(storeKey);
            const disabled = busy || (!selected && full);
            return (
              <label key={storeKey} className={cn(
                'flex min-h-14 items-center gap-3 rounded-2xl border bg-card px-3.5 py-2.5 text-base font-semibold transition focus-within:ring-4 focus-within:ring-ring/30',
                selected ? 'border-primary bg-accent/50' : 'border-border',
                disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:border-primary/50'
              )}>
                <input type="checkbox" className="sr-only" checked={selected} disabled={disabled}
                  onChange={() => setChosen(current => selected ? current.filter(key => key !== storeKey)
                    : PRODUCTION_STORES.filter(key => key === storeKey || current.includes(key)))} />
                <span aria-hidden className={cn('flex size-6 shrink-0 items-center justify-center rounded-md border',
                  selected ? 'border-primary bg-primary text-primary-foreground' : 'border-input')}>
                  {selected && <Check className="size-4" strokeWidth={3} />}
                </span>
                <span className="min-w-0">{chainName(t, storeKey)}</span>
              </label>
            );
          })}
        </fieldset>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border/70 p-4 sm:p-5">
        <p role="status" className="text-sm">
          <span className="font-semibold">{fill(t.storesChosen, { count: chosen.length, max: MAX_COMPARED_STORES })}</span>
          {full && <span className="block text-muted-foreground">{t.storesFull}</span>}
        </p>
        <Button className="h-11 text-base" disabled={busy || !chosen.length || !changed} onClick={() => onSave(chosen)}>{t.compareThese}</Button>
      </footer>
    </>
  );
}

/** The stores the cart is compared in, and the way to choose others. */
export function ComparedStores({ storeKeys, busy, onEdit }: { storeKeys: string[]; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <section className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2.5 rounded-2xl border border-border/70 bg-card p-4 text-start">
      <div className="min-w-0 flex-1 basis-36">
        <h3 className="text-sm text-muted-foreground">{t.comparedStores}</h3>
        <p className="text-base font-semibold">
          {storeKeys.map((key, index) => (
            <Fragment key={key}>{index > 0 && ' · '}<span className="whitespace-nowrap">{chainName(t, key)}</span></Fragment>
          ))}
        </p>
      </div>
      <SubstituteDialog open={open} onOpenChange={setOpen} title={t.chooseStoresTitle}
        description={fill(t.chooseStoresHelp, { max: MAX_COMPARED_STORES })}
        trigger={<Button variant="outline" disabled={busy}><Store />{t.chooseStores}</Button>}>
        {open && (
          <StoreChoices storeKeys={storeKeys} busy={busy} onSave={chosen => {
            setOpen(false);
            void onEdit({ op: 'set_stores', storeKeys: chosen });
          }} />
        )}
      </SubstituteDialog>
    </section>
  );
}
