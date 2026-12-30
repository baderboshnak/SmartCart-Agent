'use client';

import { useRef, useState, type MouseEvent } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CartPanel } from '@/components/cart/cart-panel';
import { StoreComparison } from '@/components/stores/store-comparison';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { count } from '@/lib/client/format';
import { useMessages } from '@/lib/i18n/locale';

const DOUBLE_CLICK_MS = 350;
const SAME_PLACE_PX = 24;

/**
 * Edits show at once, so the second click of a double click would hit whatever moved into place.
 * Phones report a double tap as two single clicks, so it is told by its time and place.
 */
function useDoubleClickGuard() {
  const last = useRef<{ button: Element | null; time: number; x: number; y: number }>({ button: null, time: 0, x: 0, y: 0 });
  return (event: MouseEvent) => {
    const button = (event.target as Element).closest('button');
    const { timeStamp: time, clientX: x, clientY: y } = event;
    const previous = last.current;
    // The keyboard (detail 0) has no place to miss.
    if (event.detail > 0 && button !== previous.button && time - previous.time < DOUBLE_CLICK_MS &&
        Math.hypot(x - previous.x, y - previous.y) < SAME_PLACE_PX) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    last.current = { button, time, x, y };
  };
}

export function CartTabs({ cart, busy, updating, onEdit, onAsk }: {
  cart: CartView | null;
  /** The cart cannot be edited right now, for example while the assistant works on it. */
  busy: boolean;
  /** The last edits are being saved and priced: prices on screen can be out of date. */
  updating: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const [tab, setTab] = useState('cart');
  const t = useMessages();
  const ignoreSecondClick = useDoubleClickGuard();
  const items = cart?.items.length ?? 0;
  const editFromComparison: CartEditHandler = operation => {
    if (operation.op === 'select_store') setTab('cart');
    return onEdit(operation);
  };
  return (
    <Tabs value={tab} onValueChange={setTab} className="h-full min-h-0 gap-0" onClickCapture={ignoreSecondClick}>
      <div className="relative flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-6 pt-6 pb-3 pe-12 lg:pe-6">
        {updating && <span aria-hidden className="absolute inset-x-6 bottom-1 h-0.5 animate-pulse rounded-full bg-primary/60" />}
        <h2 className="font-display text-2xl font-semibold tracking-tight">{t.cartTitle}</h2>
        <TabsList aria-label={t.cartTitle} className="h-auto min-h-9 gap-3 rounded-none border-0 bg-transparent p-0 shadow-none">
          <TabsTrigger value="cart" className="min-h-9 flex-none rounded-md px-0 text-xs data-[state=active]:bg-transparent data-[state=active]:shadow-none">
            {tab === 'cart' && items ? count(items, t.item, t.items) : t.tabCart}
          </TabsTrigger>
          <TabsTrigger value="stores" className="min-h-9 flex-none rounded-md px-0 text-xs text-primary underline-offset-4 hover:underline data-[state=active]:bg-transparent data-[state=active]:underline data-[state=active]:shadow-none">
            {t.tabStores}
          </TabsTrigger>
        </TabsList>
      </div>
      <p role="status" className="sr-only">{updating && t.updatingPrices}</p>
      <TabsContent value="cart" className="scrollbar-thin min-h-0 overflow-y-auto px-6 pb-10">
        <CartPanel cart={cart} busy={busy} updating={updating} onEdit={onEdit} onAsk={onAsk} />
      </TabsContent>
      <TabsContent value="stores" className="scrollbar-thin min-h-0 overflow-y-auto px-6 pb-10">
        <StoreComparison cart={cart} busy={busy} updating={updating} onEdit={editFromComparison} />
      </TabsContent>
    </Tabs>
  );
}
