'use client';

import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import { isStoreRetailer, type StoreRetailer } from '@/lib/checkout/types';
import { api, ApiError, type CartView, type CheckoutStatus, type ProductLink, type TransferResult } from '@/lib/client/api';

type SyncResult =
  | { state: 'syncing' }
  | { state: 'saved'; transfer: TransferResult }
  /** The store cart already holds `count` products the basket does not have: keep or replace them? */
  | { state: 'choice'; count: number }
  | { state: 'failed'; message: string; code?: string };

type SyncEntry = SyncResult & { revision: number };
type LinkEntry = { revision: number; links: ProductLink[] };

export const CheckoutSyncContext = createContext<ReturnType<typeof useCheckoutSync> | null>(null);

export function useCheckoutConfirmation(validUntil?: number): boolean {
  const [lastExpiry, setLastExpiry] = useState(0);
  useEffect(() => {
    if (!validUntil || validUntil <= Date.now()) return;
    const timer = setTimeout(() => setLastExpiry(validUntil), validUntil - Date.now());
    return () => clearTimeout(timer);
  }, [validUntil]);
  return Boolean(validUntil && validUntil !== lastExpiry && validUntil > Date.now());
}

/** One background sync per store order and revision, shared by desktop and mobile cart views. */
export function useCheckoutSync(cart: CartView | null, busy: boolean) {
  const [status, setStatus] = useState<CheckoutStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [orders, setOrders] = useState<Record<string, SyncEntry>>({});
  const [productLinks, setProductLinks] = useState<Record<string, LinkEntry>>({});
  const active = useRef(new Set<StoreRetailer>());
  const generation = useRef(0);
  const statusRequest = useRef(0);
  /** The customer's answer about products already in a store cart, sent with the next sync. */
  const choices = useRef<Record<string, 'keep' | 'replace'>>({});
  const eligible = cart?.status === 'COMPLETE' && Boolean(cart.basket?.parts.length);
  const hasLinkedCheckout = eligible && cart?.basket?.parts.some(part => isStoreRetailer(part.retailer) && !part.basketLink);

  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const next = await api.checkoutStatus();
      if (statusRequest.current === request) {
        setStatus(next);
        setStatusError(null);
      }
    } catch (error) {
      if (statusRequest.current === request) {
        setStatus(null);
        setStatusError(error instanceof Error ? error.message : String(error));
      }
    }
  }, []);

  useEffect(() => {
    if (hasLinkedCheckout) void refresh();
  }, [hasLinkedCheckout, refresh]);

  useEffect(() => {
    if (!eligible || !cart?.basket) return;
    const { revision, basket } = cart;
    const session = generation.current;
    let active = true;
    for (const { storeKey, retailer } of basket.parts) {
      if (!isStoreRetailer(retailer)) continue;
      void api.basketLinks(storeKey).then(result => {
        if (active && generation.current === session && result.storeKey === storeKey) {
          setProductLinks(previous => ({ ...previous, [storeKey]: { revision, links: result.links } }));
        }
      }).catch(() => {
        // Item rows can still fall back to retailer search when the lookup fails.
      });
    }
    return () => { active = false; };
  }, [cart, eligible]);

  useEffect(() => {
    if (!cart || !eligible || busy || !status?.enabled) return;
    const revision = cart.revision;
    const session = generation.current;
    for (const { storeKey, retailer, basketLink } of cart.basket!.parts) {
      if (basketLink || !isStoreRetailer(retailer) || active.current.has(retailer) || orders[storeKey]?.revision === revision ||
          !status.connections.some(connection => connection.retailer === retailer && connection.connected)) continue;

      active.current.add(retailer);
      setOrders(previous => ({ ...previous, [storeKey]: { revision, state: 'syncing' } }));
      const finish = (result: SyncResult) => {
        if (generation.current !== session) return;
        active.current.delete(retailer);
        setOrders(previous => ({ ...previous, [storeKey]: { ...result, revision } }));
      };
      const existing = choices.current[storeKey];
      delete choices.current[storeKey];
      void api.sendToStore(revision, storeKey, existing).then(({ transfer }) => {
        if (transfer.storeKey !== storeKey || transfer.retailer !== retailer) throw new Error('This store order changed. Review your cart and try again.');
        finish(transfer.existingInStoreCart ? { state: 'choice', count: transfer.existingInStoreCart } : { state: 'saved', transfer });
      }).catch(error => {
        finish({ state: 'failed', message: error instanceof Error ? error.message : String(error),
          ...(error instanceof ApiError ? { code: error.code } : {}) });
        if (generation.current === session && error instanceof ApiError && error.code === 'STORE_NOT_LOGGED_IN') {
          setStatus(previous => previous && { ...previous, connections: previous.connections.map(connection =>
            connection.retailer === retailer ? { ...connection, connected: false, account: null, connectedAt: null } : connection
          ) });
        }
      });
    }
  }, [busy, cart, eligible, orders, status]);

  const retry = (storeKey: string) => setOrders(previous => {
    const { [storeKey]: _discarded, ...rest } = previous;
    return rest;
  });

  /** Answer the question about products already in the store cart, and sync again. */
  const choose = (storeKey: string, existing: 'keep' | 'replace') => {
    choices.current[storeKey] = existing;
    retry(storeKey);
  };

  function reset() {
    generation.current++;
    statusRequest.current++;
    active.current.clear();
    choices.current = {};
    setOrders({});
    setProductLinks({});
    setStatus(null);
    setStatusError(null);
  }

  return { status, statusError, orders, productLinks, refresh, retry, choose, reset };
}
