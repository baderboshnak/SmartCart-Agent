'use client';

import { CheckCircle2, Loader2, RotateCcw, Undo2 } from 'lucide-react';
import { useEffect, useEffectEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import { api, type CartEditHandler, type CartView } from '@/lib/client/api';
import { forgetMove } from '@/lib/client/basket-moves';
import { fill } from '@/lib/client/format';
import { localizedError, localizedQuantity, useMessages } from '@/lib/i18n/locale';

/** Undo the last change to the cart (a chat request or an edit). */
export function UndoButton({ cart, busy, onEdit }: { cart: CartView; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  if (!cart.canUndo) return null;
  return (
    <Button variant="outline" disabled={busy} onClick={() => void onEdit({ op: 'undo' })} title={t.undoHint}>
      <Undo2 />{t.undo}
    </Button>
  );
}

export function RecentRemoval({ removed, busy, onEdit, onDone }: {
  removed: CartView['removedItems'][number];
  busy: boolean;
  onEdit: CartEditHandler;
  onDone: () => void;
}) {
  const t = useMessages();
  const done = useEffectEvent(onDone);
  useEffect(() => {
    const timer = window.setTimeout(() => done(), 8000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="sticky top-0 z-10 flex items-center justify-between gap-2 rounded-xl border border-border bg-popover px-3.5 py-2 text-base shadow-lift">
      <p role="status" className="min-w-0">
        <bdi className="font-medium"><MixedText text={removed.product} /></bdi>
        <span className="text-muted-foreground"> · {t.removedFromCart}</span>
      </p>
      <Button variant="ghost" disabled={busy} onClick={() => void onEdit({ op: 'restore_item', itemId: removed.itemId })}>
        <Undo2 />{t.undo}
      </Button>
    </div>
  );
}

export function RecordPurchase({ storeKey, revision, busy, storeLabel }: {
  storeKey: string;
  revision: number;
  busy: boolean;
  storeLabel?: string;
}) {
  const t = useMessages();
  const [saving, setSaving] = useState(false);
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function recordPurchase() {
    setSaving(true);
    setError(null);
    try {
      await api.recordPurchase(storeKey, revision);
      forgetMove(storeKey.split(':')[0]!);
      setSavedRevision(revision);
    } catch (caught) {
      setError(localizedError(t, caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-1.5">
      {savedRevision === revision
        ? <p role="status" className="flex items-start gap-2 text-sm font-medium text-primary">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
          <span>{storeLabel && <><bdi>{storeLabel}</bdi> · </>}{t.purchaseRecorded}</span>
        </p>
        : <Button variant="outline" disabled={busy || saving} onClick={() => void recordPurchase()}>
          {saving ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
          {storeLabel ? fill(t.recordStorePurchase, { store: storeLabel }) : t.recordPurchase}
        </Button>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

/** Products taken out of the cart recently, each with a way to put it back. */
export function RemovedItems({ cart, busy, onEdit }: { cart: CartView; busy: boolean; onEdit: CartEditHandler }) {
  const t = useMessages();
  if (!cart.removedItems.length) return null;
  return (
    <details className="rounded-2xl border border-border/70 bg-card p-4">
      <summary className="cursor-pointer text-base font-semibold select-none">
        {fill(t.removedTitle, { count: cart.removedItems.length })}
      </summary>
      <ul className="mt-3 space-y-2">
        {cart.removedItems.map(entry => (
          <li key={entry.itemId} className="flex items-center justify-between gap-3 text-base">
            <span className="min-w-0">
              <span className="block truncate text-foreground/80 line-through decoration-destructive/50"><bdi><MixedText text={entry.product} /></bdi></span>
              <span className="text-sm text-muted-foreground">{localizedQuantity(t, entry.quantityLabel)}</span>
            </span>
            <Button variant="outline" className="shrink-0" disabled={busy}
              onClick={() => void onEdit({ op: 'restore_item', itemId: entry.itemId })}>
              <RotateCcw />{t.restoreItem}
            </Button>
          </li>
        ))}
      </ul>
    </details>
  );
}
