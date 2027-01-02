'use client';

import { useRef, useState, type MouseEvent } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CartPanel } from '@/components/cart/cart-panel';
import { StoreComparison } from '@/components/stores/store-comparison';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { useMessages } from '@/lib/i18n/locale';

const DOUBLE_CLICK_MS = 350;
const SAME_PLACE_PX = 24;

/**
 * Edits show at once, so the second click of a double click would hit whatever moved into place.
 * Many phones report a double tap as two single clicks, so it is also told by its time and place.
 */
function useDoubleClickGuard() {
  const last = useRef<{ button: Element | null; time: number; x: number; y: number }>({ button: null, time: 0, x: 0, y: 0 });
  return (event: MouseEvent) => {
    const button = (event.target as Element).closest('button');
    const { timeStamp: time, clientX: x, clientY: y } = event;
    const previous = last.current;
    // The keyboard (detail 0) has no place to miss. A detail over 1 is the browser counting a double click itself.
    if (event.detail > 0 && button !== previous.button && (event.detail > 1 || time - previous.time < DOUBLE_CLICK_MS) &&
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
      {/* On a phone the sheet's close button sits at the end of this row. */}
      <div className="relative shrink-0 px-4 pt-3 pb-3.5 pe-14 sm:ps-6 lg:px-6 lg:pt-4">
        {updating && <span aria-hidden className="absolute inset-x-6 bottom-1 h-0.5 animate-pulse rounded-full bg-primary/60" />}
        <h2 className="sr-only">{t.cartTitle}</h2>
        <TabsList aria-label={t.cartTitle} className="h-12 w-full">
          <TabsTrigger value="cart" className="text-base">
            {t.tabCart}
            {items > 0 && <span className="min-w-6 rounded-full bg-primary px-1.5 text-center text-sm leading-6 text-primary-foreground tabular-nums">{items}</span>}
          </TabsTrigger>
          <TabsTrigger value="stores" className="text-base">{t.tabStores}</TabsTrigger>
        </TabsList>
      </div>
      <p role="status" className="sr-only">{updating && t.updatingPrices}</p>
      <TabsContent value="cart" className="scrollbar-thin min-h-0 overflow-y-auto px-4 pb-10 sm:px-6">
        <CartPanel cart={cart} busy={busy} updating={updating} onEdit={onEdit} onAsk={onAsk} onCompare={() => setTab('stores')} />
      </TabsContent>
      <TabsContent value="stores" className="scrollbar-thin min-h-0 overflow-y-auto px-4 pb-10 sm:px-6">
        <StoreComparison cart={cart} busy={busy} updating={updating} onEdit={editFromComparison} />
      </TabsContent>
    </Tabs>
  );
}
