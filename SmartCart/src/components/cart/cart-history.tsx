'use client';

import { RotateCcw, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill } from '@/lib/client/format';
import { localizedQuantity, useMessages } from '@/lib/i18n/locale';

/** Undo the last change to the cart (a chat request or an edit). */
export function UndoButton({ cart, busy, onEdit }: { cart: CartView; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  if (!cart.canUndo) return null;
  return (
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void onEdit({ op: 'undo' })} title={t.undoHint}>
      <Undo2 />{t.undo}
    </Button>
  );
}

/** Products taken out of the cart recently, each with a way to put it back. */
export function RemovedItems({ cart, busy, onEdit }: { cart: CartView; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  if (!cart.removedItems.length) return null;
  return (
    <details open className="group rounded-2xl border border-destructive/30 bg-destructive/5 p-4 shadow-soft">
      <summary className="cursor-pointer text-sm font-semibold text-destructive select-none">
        {fill(t.removedTitle, { count: cart.removedItems.length })}
      </summary>
      <ul className="mt-3 space-y-2">
        {cart.removedItems.map(entry => (
          <li key={entry.itemId} className="flex items-center justify-between gap-3 text-sm">
            <span className="min-w-0">
              <bdi className="block truncate text-foreground/80 line-through decoration-destructive/50"><MixedText text={entry.product} /></bdi>
              <span className="text-xs text-muted-foreground">{localizedQuantity(t, entry.quantityLabel)}</span>
            </span>
            <Button size="sm" variant="outline" className="shrink-0" disabled={busy}
              onClick={() => void onEdit({ op: 'restore_item', itemId: entry.itemId })}>
              <RotateCcw />{t.restoreItem}
            </Button>
          </li>
        ))}
      </ul>
    </details>
  );
}
