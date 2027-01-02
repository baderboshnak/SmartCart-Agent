'use client';

import { AlertTriangle } from 'lucide-react';
import { ItemSubstitutes } from '@/components/cart/substitute-picker';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { fill, friendlyAmount, listOf } from '@/lib/client/format';
import { productEmoji } from '@/lib/client/product-emoji';
import { localizedQuantity, localizedStore, useMessages } from '@/lib/i18n/locale';

type Item = CartView['items'][number];

/** The products the shown store lacks, where they are sold instead, and how to finish the basket here. */
export function MissingProducts({ cart, items, store, busy, onEdit, onAsk, onCompare }: {
  cart: CartView;
  items: Item[];
  /** The store the basket is for. */
  store: { storeKey: string; storeName: string } | undefined;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
  onCompare?: () => void;
}) {
  const t = useMessages();
  if (!items.length) return null;
  const soldAt = (itemId: string) => cart.stores
    .filter(entry => entry.storeKey !== store?.storeKey && !entry.missingItems.some(missing => missing.itemId === itemId))
    .map(entry => localizedStore(t, entry.storeName));
  return (
    <section className="rounded-2xl border border-warning/35 bg-warning-soft p-4">
      <h3 className="flex items-start gap-2 text-base font-semibold">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-gold-foreground" aria-hidden />
        {store ? fill(t.missingAt, { store: localizedStore(t, store.storeName) }) : t.missingEverywhereTitle}
      </h3>
      <p className="mt-1 text-sm text-foreground/75">{t.missingHelp}</p>
      <ul className="mt-2 divide-y divide-warning/25">
        {items.map(item => {
          const stores = soldAt(item.id);
          return (
            <li key={item.id} className="space-y-2.5 py-3 last:pb-0">
              <div className="flex items-start gap-3">
                <span aria-hidden className="text-2xl leading-7">{productEmoji(item.product)}</span>
                <div className="min-w-0">
                  <p className="text-base leading-snug font-semibold"><bdi><MixedText text={item.product} /></bdi></p>
                  <p className="text-sm text-foreground/75">
                    {localizedQuantity(t, friendlyAmount(item.quantityLabel))} · {stores.length
                      ? fill(t.availableAt, { stores: listOf(stores, t.lang) }) : t.missingEverywhere}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {store ? (
                  <StoreSubstitutes storeKey={store.storeKey} items={[{ itemId: item.id, product: item.product, reason: '' }]} cartItems={cart.items}
                    revision={cart.revision} busy={busy} onEdit={onEdit} onAsk={onAsk} className="w-auto" />
                ) : (
                  <ItemSubstitutes target={{ itemId: item.id, product: item.product, picked: item.picked, originalProduct: item.originalProduct }}
                    revision={cart.revision} busy={busy} onEdit={onEdit} onAsk={onAsk} />
                )}
                <Button variant="ghost" disabled={busy} onClick={() => void onEdit({ op: 'remove_item', itemId: item.id })}>{t.skipMissingProduct}</Button>
              </div>
            </li>
          );
        })}
      </ul>
      {onCompare && cart.stores.length > 1 && (
        <Button variant="link" className="mt-3 h-auto p-0" onClick={onCompare}>{t.tabStores}</Button>
      )}
    </section>
  );
}
