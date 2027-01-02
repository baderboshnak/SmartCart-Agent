'use client';

import { useState } from 'react';
import { SubstituteDialog, SubstitutePicker } from '@/components/cart/substitute-picker';
import { Button } from '@/components/ui/button';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { useMessages } from '@/lib/i18n/locale';

type MissingItem = CartView['stores'][number]['missingItems'][number];
type ResolvableItem = MissingItem & { itemId: string };

/** Finish a basket at one store: pick a substitute (or skip) for each product the store lacks. */
export function StoreSubstitutes({ storeKey, items, cartItems, revision, busy, onEdit, onAsk, onlineOnly = false, className = 'w-full' }: {
  storeKey: string;
  items: MissingItem[];
  cartItems: CartView['items'];
  revision: number;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
  /** Only substitutes the retailer's online store sells. */
  onlineOnly?: boolean;
  /** For the button that opens the picker. */
  className?: string;
}) {
  const t = useMessages();
  const available = items.filter((item): item is ResolvableItem => Boolean(item.itemId));
  const [open, setOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const item = available.find(entry => entry.itemId === activeId) ?? available[0];
  if (!item) return null;
  const cartItem = cartItems.find(entry => entry.id === item.itemId);

  return (
    <SubstituteDialog
      open={open}
      onOpenChange={setOpen}
      title={t.chooseSubstitute}
      description={<><bdi>{item.product}</bdi> · {t.substituteTitle}</>}
      trigger={<Button variant="outline" className={className} disabled={busy}>{t.chooseSubstitute}</Button>}
    >
      {available.length > 1 && (
        <label className="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-3 text-sm sm:px-5">
          <span>{t.missingProduct}</span>
          <select value={item.itemId} disabled={busy} onChange={event => setActiveId(event.target.value)}
            className="min-w-0 max-w-full flex-1 rounded-xl border border-border bg-card px-3 py-2">
            {available.map(entry => <option key={entry.itemId} value={entry.itemId}>{entry.product}</option>)}
          </select>
        </label>
      )}
      {open && (
        <SubstitutePicker
          key={`${revision}:${item.itemId}`}
          target={{ itemId: item.itemId, product: item.product, picked: Boolean(cartItem?.picked), originalProduct: cartItem?.originalProduct ?? null }}
          revision={revision}
          busy={busy}
          onEdit={onEdit}
          onAsk={onAsk}
          storeKey={storeKey}
          lockStore
          allowSkip
          onlineOnly={onlineOnly}
          onSaved={() => { if (available.length === 1) setOpen(false); else setActiveId(null); }}
        />
      )}
    </SubstituteDialog>
  );
}
