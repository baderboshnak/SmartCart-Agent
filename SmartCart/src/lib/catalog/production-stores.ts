const PRODUCTION_STORES: readonly string[] = [
  'shufersal:7290027600007:002:413',
  'rami_levy:7290058140886:001:039',
  'keshet_teamim:7290785400000:001:016',
  'carrefour:7290055700007:001:530'
];

export function productionStoreKeys(): readonly string[] | undefined {
  return process.env.VERCEL_ENV === 'production' ? PRODUCTION_STORES : undefined;
}

export function isActiveStore(storeKey: string): boolean {
  return productionStoreKeys()?.includes(storeKey) ?? true;
}
