import type { CatalogRecord } from '@engine/engine-types.mjs';
import type { ProductDocument } from './normalize';
import { isRunningDeal, israelTime, singlePackDeal } from './store-deals';

/** How long a price read from the store's website counts instead of the one on its price list. */
export const WEBSITE_PRICE_TTL_MS = 24 * 60 * 60_000;

/** Leaves out what only the searches and the updates use. */
export const SHOPPING_PROJECTION: Record<string, 0> = {
  storeKey: 0, searchTokens: 0, catalog: 0, dataQuality: 0, importedAt: 0, updatedAt: 0, barcode: 0, source: 0,
  'pricing.listedPriceCents': 0
};

export type StoredProduct = CatalogRecord & Pick<ProductDocument, 'linked' | 'deals' | 'website'>;

const cents = (ils: number) => Math.round(ils * 100);

/**
 * A stored product as shopping sees it: with the name, maker and size that the lists of all stores agree
 * on for its barcode, and at today's price. That is the price on the store's website when it was read
 * within a day, or else the price list's, both with the running sale.
 */
export function shoppingRecord(row: StoredProduct, now = new Date()): CatalogRecord {
  const { linked, deals: saved, website: read, ...product } = row;
  const website = read && now.getTime() - read.checkedAt.getTime() < WEBSITE_PRICE_TTL_MS ? read : undefined;
  const offers = (website?.deals ?? saved ?? []).filter(deal => isRunningDeal(deal, now));
  // Shufersal's website shows one price, already with the sale. Rami Levy's shows the regular price and its sales.
  const regular = website?.deals ? website.priceIls : product.pricing.listedPriceIls;
  const one = website && !website.deals ? website.priceIls : undefined;
  const sale = singlePackDeal(offers, regular);
  const known = sale && (one === undefined || cents(sale.totalIls) === cents(one)) ? sale : undefined;
  const price = one ?? sale?.totalIls ?? regular;
  const deals = offers.filter(deal => deal.quantity > 1 && cents(deal.totalIls) < deal.quantity * cents(price));
  return {
    ...product,
    ...(linked?.name ? { name: linked.name } : {}),
    ...(linked?.manufacturer ? { manufacturer: { ...product.manufacturer, name: linked.manufacturer } } : {}),
    ...(linked?.package ? { package: { ...linked.package, isWeighted: product.package.isWeighted } } : {}),
    pricing: {
      ...product.pricing,
      listedPriceIls: price,
      ...(known ? { regularPriceIls: regular, ...(known.endsAt ? { saleEndsAt: known.endsAt } : {}), ...(known.limit ? { saleLimit: known.limit } : {}) } : {})
    },
    ...(deals.length ? { deals: deals.map(({ startsAt: _startsAt, ...deal }) => deal) } : {}),
    ...(website ? { priceUpdatedAt: israelTime(website.checkedAt) } : {})
  };
}
