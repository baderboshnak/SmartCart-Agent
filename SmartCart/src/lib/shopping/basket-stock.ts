import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import type { Basket, BasketResult } from '@engine/smartcart-basket-optimizer.mjs';
import type { PurchaseOption, QuantityPriceOptions } from '@engine/smartcart-quantity-price.mjs';
import { supplierProducts, type SupplierProduct } from '@/lib/catalog/supplier-products';
import { saveWebsitePrices } from '@/lib/catalog/website-prices';
import type { CartCalculation } from '@/lib/shared/types';
import { CANDIDATES_PER_STORE } from '@/lib/shopping/search';

/** Every basket shown for a store: its complete ones, or what it does have when items are missing. */
const shownForStores = (result: BasketResult) =>
  [...result.storeComparisons, ...(result.excludedStores ?? []).flatMap(({ available }) => available ? [available] : [])]
    .flatMap(store => [store.cheapest, store.preferencesFirst]);

// Shufersal needs a page per product. Rami Levy answers for a whole list in one request, so it is asked
// about every product that fits: none of the 20 cheapest tunas was sold online, but 10 of the next 30 were.
const MAX_CHECKS = { shufersal: { products: 24, optionsPerLine: 2 }, rami_levy: { products: 400, optionsPerLine: CANDIDATES_PER_STORE } } as const;
// Rami Levy answers in about a second, and 24 Shufersal pages take about five.
const STOCK_CHECK_TIMEOUT_MS = 5_000;
// After the timeout the lookup stops and still returns the products it has already checked.
const PARTIAL_ANSWER_MS = 700;
const CONFIRMATION_TTL_MS = 3 * 60_000;

/** Whether a website asks something else than the basket counts with. Its deals are compared by what they ask. */
function asksAnotherPrice({ priceIls, regularPriceIls, deals }: NonNullable<SupplierProduct['offer']>, option: PurchaseOption): boolean {
  const packs = (list: PurchaseOption['deals'] = []) => JSON.stringify(list.filter(deal => deal.quantity > 1)
    .map(deal => [deal.quantity, deal.totalIls, deal.limit]).sort());
  return priceIls !== null && (priceIls !== option.listedPriceIls || (deals !== undefined &&
    ((regularPriceIls ?? priceIls) !== (option.regularPriceIls ?? option.listedPriceIls) || (option.type === 'PACKAGED' && packs(deals) !== packs(option.deals)))));
}

/** Prioritize products the optimizer would buy, then a short list of eligible replacements. */
export async function checkBasketStock(db: Db, result: BasketResult, files: QuantityPriceOptions[], lookup = supplierProducts) {
  const groups = Object.entries(MAX_CHECKS).map(async ([retailer, limit]) => {
    const primary = shownForStores(result).filter(basket => basket.retailer === retailer)
      .flatMap(basket => basket.items.flatMap(line => line.products.map(product => product.productId)));
    // The cheapest product of every line first, then every second one, so a long list leaves no line out.
    const lines = files.flatMap(file => file.stores.filter(store => store.retailer === retailer).map(store => store.options));
    const alternatives = Array.from({ length: limit.optionsPerLine }, (_, place) => lines.flatMap(options => options[place]?.productId ?? [])).flat();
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
  const options = new Map(files.flatMap(file => file.stores.flatMap(store => store.options.map(option => [option.productId, option] as const))));
  const other = Object.entries(offers).filter(([id, { offer }]) => offer && options.has(id) && asksAnotherPrice(offer, options.get(id)!));
  const repriced: Map<string, CatalogRecord> = other.length ? await saveWebsitePrices(db, Object.fromEntries(other)) : new Map();
  return { confirmed, unavailable, repriced };
}

/** Prefer stock-confirmed options when they can cover the same line in the same store. */
export function applyBasketStock(files: QuantityPriceOptions[], result: BasketResult, stock: Pick<Awaited<ReturnType<typeof checkBasketStock>>, 'confirmed' | 'unavailable'>): boolean {
  const affected = new Set(shownForStores(result)
    .flatMap(basket => basket.items.filter(line => line.products.some(product => stock.unavailable.has(product.productId)))
      .map(line => `${basket.storeKey}:${line.itemIndex}`)));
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
