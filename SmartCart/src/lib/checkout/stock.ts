export type OnlineStock = 'inStock' | 'outOfStock' | 'unknown';
export type CheckoutStock = OnlineStock | 'quantityUnavailable';
export interface CheckoutStockOffer {
  status: CheckoutStock;
  onlineCode?: string;
}
export const CHECKOUT_CONFIRMATION_MS = 60_000;

export function shufersalPurchaseLimit(html: string): number | undefined {
  const limit = Number(html.match(/\bdata-max-qty\s*=\s*["'](\d+)["']/iu)?.[1]);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

export function shufersalOnlineStock(html: string): OnlineStock {
  const tag = html.match(/<(?:meta|span|link)\b[^>]*\bitemprop\s*=\s*["']availability["'][^>]*>/iu)?.[0];
  const value = tag?.match(/\b(?:href|content)\s*=\s*["']([^"']+)["']/iu)?.[1]?.split('/').at(-1)?.toLowerCase();
  return value === 'instock' ? 'inStock' : value === 'outofstock' || value === 'soldout' ? 'outOfStock' : 'unknown';
}

export function ramiLevyOnlineStock(branches: unknown, store: number): OnlineStock {
  if (!Array.isArray(branches) || !branches.length || !branches.every(branch =>
    (typeof branch === 'number' || typeof branch === 'string' && /^\d+$/u.test(branch)) && Number.isInteger(Number(branch)))) {
    return 'unknown';
  }
  return branches.some(branch => Number(branch) === store) ? 'inStock' : 'outOfStock';
}
