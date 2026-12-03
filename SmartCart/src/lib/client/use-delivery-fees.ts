'use client';

import { useEffect, useState } from 'react';
import type { DeliveryFee } from '@/lib/catalog/delivery-fees';
import type { StoreRetailer } from '@/lib/checkout/types';
import { api } from '@/lib/client/api';

export type DeliveryFees = Record<StoreRetailer, DeliveryFee>;
let pending: Promise<DeliveryFees> | undefined;
let cached: { value: DeliveryFees; expiresAt: number } | undefined;

function loadFees(): Promise<DeliveryFees> {
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
  return pending ??= api.deliveryFees().then(value => {
    const delay = Object.values(value).every(fee => fee.amountIls !== null) ? 3_600_000 : 60_000;
    cached = { value, expiresAt: Date.now() + delay };
    return value;
  }).finally(() => { pending = undefined; });
}

export function useDeliveryFees(enabled = true): DeliveryFees | undefined {
  const [fees, setFees] = useState<DeliveryFees>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const refresh = () => { void loadFees().then(value => { if (active) setFees(value); }).catch(() => {}); };
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => { active = false; clearInterval(timer); };
  }, [enabled]);
  return fees;
}
