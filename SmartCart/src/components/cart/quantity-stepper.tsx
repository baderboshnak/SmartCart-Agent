'use client';

import { Minus, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill, friendlyAmount } from '@/lib/client/format';
import { localizedQuantity, useMessages } from '@/lib/i18n/locale';
import { quantitySteps, type EditedQuantity } from '@/lib/shopping/quantity-units';

/** − amount +, where one press is one package. At the smallest amount, − becomes "remove". */
export function QuantityStepper({ item, packageStep, busy, onEdit }: {
  item: CartView['items'][number];
  packageStep?: number;
  busy: boolean;
  onEdit: CartEditHandler;
}) {
  const t = useMessages();
  const label = localizedQuantity(t, friendlyAmount(item.quantityLabel));
  const steps = quantitySteps(item.quantity, packageStep);
  if (!steps) return <span className="text-sm font-semibold">{label}</span>;
  const { less, more } = steps;
  const save = (quantity: EditedQuantity) => void onEdit({ op: 'set_quantity', itemId: item.id, quantity });
  return (
    <div className="inline-flex items-center rounded-xl border border-border bg-surface">
      {/* Two buttons with their own keys: the second click of a double click on − must not remove the product. */}
      {less ? (
        <Button key="less" size="icon" variant="ghost" disabled={busy} aria-label={fill(t.stepLess, { product: item.product })} onClick={() => save(less)}>
          <Minus />
        </Button>
      ) : (
        <Button key="remove" size="icon" variant="ghost" disabled={busy} aria-label={fill(t.removeTag, { value: item.product })}
          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          onClick={() => void onEdit({ op: 'remove_item', itemId: item.id })}>
          <Trash2 />
        </Button>
      )}
      <span className="min-w-16 px-1 text-center text-sm font-semibold tabular-nums">{label}</span>
      <Button size="icon" variant="ghost" disabled={busy} aria-label={fill(t.stepMore, { product: item.product })} onClick={() => save(more)}>
        <Plus />
      </Button>
    </div>
  );
}
