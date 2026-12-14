import type { Db } from 'mongodb';
import { after } from 'next/server';
import { PRICE_REFRESH_INTERVAL_MS, refreshPublishedPrices } from '@/lib/catalog/refresh-prices';
import { getDb } from '@/lib/db/mongodb';
import { errorMessage } from '@/lib/shared/errors';

const server = globalThis as typeof globalThis & {
  __smartcartPriceRefresh?: { nextCheckAt: number; polling?: boolean };
};
const state = (server.__smartcartPriceRefresh ??= { nextCheckAt: 0 });

export function startPublishedPriceRefresh() {
  if (state.polling || process.env.SMARTCART_PRICE_REFRESH_DISABLED === 'true') return;
  state.polling = true;
  async function poll() {
    try {
      await refreshPublishedPrices(await getDb());
    } catch (error) {
      console.warn('[catalog] Price refresh could not start', errorMessage(error).slice(0, 180));
    } finally {
      setTimeout(poll, PRICE_REFRESH_INTERVAL_MS).unref();
    }
  }
  setTimeout(poll, 0).unref();
}

export function queuePublishedPriceRefresh(db: Db) {
  const now = Date.now();
  if (!process.env.VERCEL || process.env.SMARTCART_PRICE_REFRESH_DISABLED === 'true' || state.nextCheckAt > now) return;
  state.nextCheckAt = now + PRICE_REFRESH_INTERVAL_MS;
  after(async () => { await refreshPublishedPrices(db); });
}
