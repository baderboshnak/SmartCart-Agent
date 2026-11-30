'use client';

import { useEffect, useState } from 'react';
import { api, type SupplierProduct } from '@/lib/client/api';

// The stores' own product names and photos, fetched in small batches and kept for the page's
// lifetime. Components ask for the product ids they show; ids asked for in the same tick share one
// request.

const known = new Map<string, SupplierProduct | null>();
const listeners = new Set<() => void>();
let queued = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
const BATCH = 40;

function flush() {
  timer = null;
  const ids = [...queued];
  queued = new Set();
  for (let start = 0; start < ids.length; start += BATCH) {
    const chunk = ids.slice(start, start + BATCH);
    api.supplierProducts(chunk).then(({ products }) => {
      for (const id of chunk) known.set(id, products[id] ?? null);
    }).catch(() => {
      for (const id of chunk) known.set(id, null);
    }).finally(() => {
      for (const listener of listeners) listener();
    });
  }
}

function request(ids: string[]) {
  for (const id of ids) if (!known.has(id)) queued.add(id);
  if (queued.size && !timer) timer = setTimeout(flush, 30);
}

/** Store names, photos and links for these catalog product ids (missing until loaded). */
export function useSupplierProducts(ids: string[]): Record<string, SupplierProduct | null | undefined> {
  const key = [...new Set(ids)].sort().join(',');
  const [, setVersion] = useState(0);
  useEffect(() => {
    const listener = () => setVersion(version => version + 1);
    listeners.add(listener);
    if (key) request(key.split(','));
    return () => { listeners.delete(listener); };
  }, [key]);
  return Object.fromEntries(ids.map(id => [id, known.get(id)]));
}
