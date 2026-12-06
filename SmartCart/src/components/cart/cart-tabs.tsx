'use client';

import { useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CartPanel } from '@/components/cart/cart-panel';
import { StoreComparison } from '@/components/stores/store-comparison';
import type { CartEditHandler, CartView } from '@/lib/client/api';
import { count } from '@/lib/client/format';
import { useMessages } from '@/lib/i18n/locale';

export function CartTabs({ cart, busy, onEdit, onAsk }: { cart: CartView | null; busy: boolean; onEdit: CartEditHandler; onAsk?: (text: string) => void }) {
  const [tab, setTab] = useState('cart');
  const t = useMessages();
  const items = cart?.items.length ?? 0;
  const editFromComparison: CartEditHandler = async operation => {
    const saved = await onEdit(operation);
    if (saved && operation.op === 'select_store') setTab('cart');
    return saved;
  };
  return (
    <Tabs value={tab} onValueChange={setTab} className="h-full min-h-0 gap-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-6 pt-6 pb-3 pe-12 lg:pe-6">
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
      <TabsContent value="cart" className="scrollbar-thin min-h-0 overflow-y-auto px-6 pb-10">
        <CartPanel cart={cart} busy={busy} onEdit={onEdit} onAsk={onAsk} />
      </TabsContent>
      <TabsContent value="stores" className="scrollbar-thin min-h-0 overflow-y-auto px-6 pb-10">
        <StoreComparison cart={cart} busy={busy} onEdit={editFromComparison} />
      </TabsContent>
    </Tabs>
  );
}
