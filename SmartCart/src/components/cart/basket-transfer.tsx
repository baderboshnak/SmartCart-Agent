'use client';

import { BasketLinkCheckout } from '@/components/cart/basket-link-checkout';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { localizedStore, useMessages } from '@/lib/i18n/locale';

type Part = NonNullable<CartView['basket']>['parts'][number];
interface Editing {
  cart: CartView;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}

/** The button that moves one store's products to its site. */
export function PartTransfer({ cart, part, busy, onEdit, onAsk }: Editing & { part: Part }) {
  const t = useMessages();
  if (!part.basketLink) return null;
  return (
    <BasketLinkCheckout key={cart.revision} storeKey={part.storeKey} revision={cart.revision}
      store={localizedStore(t, part.storeName)}
      editUrl={part.basketLink.editUrl}
      available={part.basketLink.available} reviewList={part.basketLink.reviewList}
      reviewStockAtRetailer={part.basketLink.reviewStockAtRetailer}
      disabled={busy} lines={cart.basket?.lines.filter(line => line.storeKey === part.storeKey) ?? []}
      cartItems={cart.items} onEdit={onEdit} onAsk={onAsk} />
  );
}

/** The same buttons under a chat answer, for a customer who asked to move the basket. */
export function ChatBasketTransfer({ cart, ...editing }: Editing) {
  const parts = cart.status === 'COMPLETE' ? cart.basket?.parts.filter(part => part.basketLink?.available) ?? [] : [];
  if (!parts.length) return null;
  return (
    <div className="max-w-md space-y-4 rounded-2xl border border-primary/25 bg-card p-4">
      {parts.map(part => <PartTransfer key={part.storeKey} cart={cart} part={part} {...editing} />)}
    </div>
  );
}
