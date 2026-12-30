import type { Db } from 'mongodb';
import type { Basket, BasketResult } from '@engine/smartcart-basket-optimizer.mjs';
import type { QuantityPriceOptions } from '@engine/smartcart-quantity-price.mjs';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import type { CartCalculation } from '@/lib/shared/types';

// Shufersal needs a page per product; Rami Levy answers for a whole list in one request.
const MAX_CHECKS = { shufersal: { products: 24, optionsPerLine: 2 }, rami_levy: { products: 400, optionsPerLine: 20 } } as const;
// Rami Levy answers in about a second, and 24 Shufersal pages take about five.
const STOCK_CHECK_TIMEOUT_MS = 5_000;
// After the timeout the lookup stops and still returns the products it has already checked.
const PARTIAL_ANSWER_MS = 700;
const CONFIRMATION_TTL_MS = 3 * 60_000;

/** Prioritize products the optimizer would buy, then a short list of eligible replacements. */
export async function checkBasketStock(db: Db, result: BasketResult, files: QuantityPriceOptions[], lookup = supplierProducts) {
  const groups = Object.entries(MAX_CHECKS).map(async ([retailer, limit]) => {
    const primary = result.storeComparisons.filter(store => store.retailer === retailer)
      .flatMap(store => [store.cheapest, store.preferencesFirst])
      .flatMap(basket => basket.items.flatMap(line => line.products.map(product => product.productId)));
    const alternatives = files.flatMap(file => file.stores.filter(store => store.retailer === retailer)
      .flatMap(store => store.options.slice(0, limit.optionsPerLine).map(option => option.productId)));
    const ids = [...new Set([...primary, ...alternatives])].slice(0, limit.products);
    if (!ids.length) return {};
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        lookup(db, ids, { signal: controller.signal, saveLater: true }).catch(() => ({})),
        new Promise<Awaited<ReturnType<typeof lookup>>>(resolve => {
          timeout = setTimeout(() => {
            controller.abort();
            timeout = setTimeout(() => resolve({}), PARTIAL_ANSWER_MS);
          }, STOCK_CHECK_TIMEOUT_MS);
        })
      ]);
    } finally {
      clearTimeout(timeout);
    }
  });
  const offers = Object.assign({}, ...await Promise.all(groups)) as Awaited<ReturnType<typeof lookup>>;
  const now = Date.now();
  const confirmed: Record<string, string> = {};
  const unavailable = new Set<string>();
  for (const [id, { offer }] of Object.entries(offers)) {
    if (!offer || !(Date.parse(offer.checkedAt) + CONFIRMATION_TTL_MS > now)) continue;
    if (offer.stock === 'outOfStock') unavailable.add(id);
    if (offer.stock === 'inStock') confirmed[id] = offer.checkedAt;
  }
  return { confirmed, unavailable };
}

/** Prefer stock-confirmed options when they can cover the same line in the same store. */
export function applyBasketStock(files: QuantityPriceOptions[], result: BasketResult, stock: Awaited<ReturnType<typeof checkBasketStock>>): boolean {
  const affected = new Set(result.storeComparisons.flatMap(store => [store.cheapest, store.preferencesFirst]
    .flatMap(basket => basket.items.filter(line => line.products.some(product => stock.unavailable.has(product.productId)))
      .map(line => `${store.storeKey}:${line.itemIndex}`))));
  let changed = false;
  files.forEach((file, index) => {
    for (const store of file.stores) {
      const available = store.options.filter(option => !stock.unavailable.has(option.productId));
      const confirmed = available.filter(option => Object.hasOwn(stock.confirmed, option.productId));
      const options = confirmed.length || affected.has(`${store.storeKey}:${index}`) ? confirmed : available;
      if (options.length === store.options.length) continue;
      changed = true;
      store.options = options;
      if (store.bestFixedPackage && !store.options.includes(store.bestFixedPackage)) {
        store.bestFixedPackage = store.options.find(option => option.status === 'CALCULATED_FIXED_PACKAGES') ?? null;
      }
      if (store.bestWeightedEstimate && !store.options.includes(store.bestWeightedEstimate)) store.bestWeightedEstimate = null;
    }
    file.optionCount = file.stores.reduce((total, store) => total + store.options.length, 0);
  });
  return changed;
}

export function hasConfirmedBasketStock(basket: Basket, calculation: CartCalculation | null): boolean {
  const now = Date.now();
  const checked = calculation?.confirmedStock;
  return Boolean(checked && basket.items.length && basket.items.every(line => line.products.every(product =>
    Date.parse(checked[product.productId] ?? '') + CONFIRMATION_TTL_MS > now)));
}
