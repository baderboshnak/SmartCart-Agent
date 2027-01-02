import { isDeepStrictEqual } from 'node:util';
import type { AnyBulkWriteOperation, Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { collections } from '@/lib/db/mongodb';
import type { ProductDocument } from './normalize';
import { SHOPPING_PROJECTION, shoppingRecord, type StoredProduct } from './shopping-record';
import type { SupplierProduct } from './supplier-products';

/** A website price this far from the price list is another product or a misread page. */
const BELIEVABLE = { lowest: 0.25, highest: 4 };

/**
 * Keep what the stores' websites ask for these products, where that differs from the price lists, so
 * baskets count with it. Returns the products whose price or sales changed, as shopping sees them now.
 */
export async function saveWebsitePrices(db: Db, offers: Record<string, Pick<SupplierProduct, 'offer'>>, now = new Date()): Promise<Map<string, CatalogRecord>> {
  const ids = Object.keys(offers).filter(id => offers[id]!.offer?.priceIls);
  const changed = new Map<string, CatalogRecord>();
  if (!ids.length) return changed;
  const products = collections.products(db);
  const operations: AnyBulkWriteOperation<ProductDocument>[] = [];
  for (const row of await products.find<StoredProduct>({ _id: { $in: ids } }, { projection: SHOPPING_PROJECTION }).toArray()) {
    const { priceIls, regularPriceIls, deals, checkedAt } = offers[row._id]!.offer!;
    const website = { priceIls: deals ? regularPriceIls ?? priceIls! : priceIls!, ...(deals ? { deals } : {}), checkedAt: new Date(checkedAt) };
    const ratio = website.priceIls / row.pricing.listedPriceIls;
    if (ratio < BELIEVABLE.lowest || ratio > BELIEVABLE.highest) continue;
    const { website: _website, ...listed } = row;
    const prices = (product: StoredProduct) => { const { pricing, deals: packs } = shoppingRecord(product, now); return { pricing, packs }; };
    const asked = { ...listed, website };
    const same = isDeepStrictEqual(prices(asked), prices(listed));
    if (same ? row.website : true) {
      operations.push({ updateOne: { filter: { _id: row._id }, update: same ? { $unset: { website: '' } } : { $set: { website } } } });
    }
    const record = shoppingRecord(same ? listed : asked, now);
    if (!isDeepStrictEqual(prices(row), { pricing: record.pricing, packs: record.deals })) changed.set(row._id, record);
  }
  if (operations.length) await products.bulkWrite(operations, { ordered: false });
  return changed;
}
