/** The branches SmartCart offers, all with published price files it can keep up to date. */
export const PRODUCTION_STORES: readonly string[] = [
  'shufersal:7290027600007:002:413',
  'rami_levy:7290058140886:001:039',
  'carrefour:7290055700007:001:530',
  'keshet_teamim:7290785400000:001:116',
  'victory:7290696200003:001:097',
  'tiv_taam:7290873255550:000:502',
  'mahsanei_hashuk:7290661400001:003:097',
  'politzer:7291059100008:001:001',
  'het_cohen:7290455000004:001:035',
  'quik:7290055700007:001:520'
];

/** The most stores one cart is compared in. Each store adds its own products to check. */
export const MAX_COMPARED_STORES = 4;
/** Compared until the customer chooses. */
export const DEFAULT_COMPARED_STORES: readonly string[] = PRODUCTION_STORES.slice(0, 2);
/** The price lists are read every 15 minutes, or once a day by the schedule on Vercel. Older prices mean that reading them fails. */
export const PRICES_OLD_AFTER_MS = 24 * 60 * 60_000;

/** App environments share the same branches. Standalone catalog tools can use the full catalog. */
export function activeStoreKeys(): readonly string[] | undefined {
  const environment = process.env.VERCEL_ENV ?? process.env.NODE_ENV;
  return environment === 'production' || environment === 'preview' || environment === 'development'
    ? PRODUCTION_STORES
    : undefined;
}

export function isActiveStore(storeKey: string): boolean {
  return activeStoreKeys()?.includes(storeKey) ?? true;
}

/**
 * The stores a cart is compared in: the customer's choice, or the default ones. Undefined only for
 * standalone tools, which compare every store in the catalog unless the cart names some.
 */
export function comparedStoreKeys(cart: { storeKeys?: readonly string[] | null }): readonly string[] | undefined {
  const chosen = (cart.storeKeys ?? []).filter(isActiveStore).slice(0, MAX_COMPARED_STORES);
  return chosen.length ? chosen : activeStoreKeys() && DEFAULT_COMPARED_STORES;
}
