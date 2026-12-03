'use client';

import { useEffect, useState } from 'react';
import { api, type SupplierProduct } from '@/lib/client/api';

// Components viewing the same offers share a short-lived request and refresh while visible.

const known = new Map<string, { value: SupplierProduct | null; expiresAt: number }>();
const listeners = new Set<() => void>();
const pending = new Set<string>();
let queued = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
const BATCH = 24;
const REFRESH_MS = 3 * 60 * 1_000;
const RETRY_MS = 30_000;

function flush() {
  timer = null;
  const ids = [...queued];
  queued = new Set();
  for (let start = 0; start < ids.length; start += BATCH) {
    const chunk = ids.slice(start, start + BATCH);
    for (const id of chunk) pending.add(id);
    api.supplierProducts(chunk).then(({ products }) => {
      for (const id of chunk) {
        const value = products[id] ?? null;
        const checked = value?.offer ? Date.parse(value.offer.checkedAt) : NaN;
        const expiresAt = Number.isFinite(checked) ? checked + REFRESH_MS : Date.now() + RETRY_MS;
        known.set(id, { value, expiresAt });
      }
    }).catch(() => {
      for (const id of chunk) known.set(id, { value: null, expiresAt: Date.now() + RETRY_MS });
    }).finally(() => {
      for (const id of chunk) pending.delete(id);
      for (const listener of listeners) listener();
    });
  }
}

function request(ids: string[]) {
  const now = Date.now();
  for (const id of ids) if (!pending.has(id) && (known.get(id)?.expiresAt ?? 0) <= now) queued.add(id);
  if (queued.size && !timer) timer = setTimeout(flush, 30);
}

/** Store names, photos and links for these catalog product ids (missing until loaded). */
export function useSupplierProducts(ids: string[]): Record<string, SupplierProduct | null | undefined> {
  const key = [...new Set(ids)].sort().join(',');
  const [, setVersion] = useState(0);
  useEffect(() => {
    if (!key) return;
    const listener = () => setVersion(version => version + 1);
    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      request(key.split(','));
      listener();
    };
    listeners.add(listener);
    refresh();
    const interval = setInterval(refresh, RETRY_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      listeners.delete(listener);
    };
  }, [key]);
  const now = Date.now();
  return Object.fromEntries(ids.map(id => {
    const entry = known.get(id);
    return [id, entry && entry.expiresAt > now ? entry.value : undefined];
  }));
}
