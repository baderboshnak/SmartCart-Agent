import type { AnyBulkWriteOperation, Db } from 'mongodb';
import { collections } from '@/lib/db/mongodb';
import { errorMessage } from '@/lib/shared/errors';
import { normalizedBarcode } from './bundle-promotions';
import { contentHash, toCatalogRecord, type ProductDocument } from './normalize';
import { PRODUCTION_STORES } from './production-stores';
import { priceReference, publishedPriceFileDetails, readPublishedPriceUpdates, type PublishedPriceUpdate } from './published-price-updates';

export const PRICE_REFRESH_INTERVAL_MS = 15 * 60_000;

export interface CatalogPriceRefresh {
  _id: string;
  nextCheckAt: Date;
  version?: string;
  tracksAvailability?: true;
  listedCodes?: string[];
}

function priceChange(product: ProductDocument, price: PublishedPriceUpdate, now: Date): AnyBulkWriteOperation<ProductDocument> | null {
  if (product.snapshotDate && product.snapshotDate > price.source.date) return null;
  const previousFile = product.source?.priceFile;
  const previousVersion = typeof product.source?.priceFileVersion === 'string' ? product.source.priceFileVersion :
    typeof previousFile === 'string' ? publishedPriceFileDetails(previousFile, product.storeKey)?.version : undefined;
  if (previousVersion && previousVersion >= price.source.version) return null;

  const filter = { _id: product._id, 'catalog.contentHash': product.catalog.contentHash };
  if ('inactive' in price) {
    const record = toCatalogRecord(product);
    record.source = { ...record.source, priceFileVersion: price.source.version, availabilityFile: price.source.name };
    return { updateOne: { filter, update: { $set: {
      'catalog.inactive': true, 'catalog.contentHash': contentHash(record), source: record.source, updatedAt: now
    } } } };
  }
  if (product.package.isWeighted !== price.weighted ||
      (!product.catalog.inactive && product.pricing.listedPriceIls === price.priceIls)) return null;
  if (price.weighted) {
    const reference = priceReference(product.package.quantity, product.package.unit);
    if (!reference || reference.family !== price.reference?.family || reference.amount !== price.reference?.amount) return null;
  }

  const record = toCatalogRecord(product);
  record.pricing.listedPriceIls = price.priceIls;
  record.snapshotDate = price.source.date;
  record.priceUpdatedAt = price.updatedAt ?? `${price.source.date}T${price.source.version.slice(8, 10)}:${price.source.version.slice(10, 12)}:${price.source.version.slice(12, 14)}`;
  const { availabilityFile: _availabilityFile, ...source } = record.source ?? {};
  record.source = { ...source, priceFile: price.source.name, priceFileVersion: price.source.version };
  return { updateOne: {
    filter,
    update: { $unset: { 'catalog.inactive': '' }, $set: {
      'pricing.listedPriceIls': price.priceIls,
      'pricing.listedPriceCents': Math.round(price.priceIls * 100),
      'catalog.contentHash': contentHash(record),
      snapshotDate: record.snapshotDate, priceUpdatedAt: record.priceUpdatedAt, source: record.source, updatedAt: now
    } }
  } };
}

export async function applyPublishedPriceUpdates(db: Db, storeKey: string, prices: Map<string, PublishedPriceUpdate | null>, now = new Date()) {
  if (!prices.size) return 0;
  const products = collections.products(db);
  const productCodes = prices.size <= 250 ? [...prices.keys()].flatMap(code =>
    Array.from({ length: 19 - code.length }, (_, padding) => code.padStart(code.length + padding, '0'))) : undefined;
  const filter = { storeKey, ...(productCodes && { productCode: { $in: productCodes } }) };
  const operations: AnyBulkWriteOperation<ProductDocument>[] = [];
  let changed = 0;
  async function saveBatch() {
    const result = await products.bulkWrite(operations, { ordered: false });
    if (result.matchedCount !== operations.length) throw new Error('Catalog prices changed during the refresh.');
    changed += result.modifiedCount;
    operations.length = 0;
  }
  for await (const product of products.find(filter)) {
    const price = prices.get(normalizedBarcode(product.productCode));
    const operation = price && priceChange(product, price, now);
    if (operation) operations.push(operation);
    if (operations.length === 500) await saveBatch();
  }
  if (operations.length) await saveBatch();
  return changed;
}

export async function refreshPublishedPrices(db: Db) {
  const state = collections.catalogPriceRefresh(db);
  const now = new Date();
  const nextCheckAt = new Date(now.getTime() + PRICE_REFRESH_INTERVAL_MS);
  const reports: Array<{ storeKey: string; changed: number; status: 'checked' | 'skipped' | 'unavailable' }> = [];
  for (const storeKey of PRODUCTION_STORES) {
    try {
      await state.updateOne({ _id: storeKey }, { $setOnInsert: { nextCheckAt: new Date(0) } }, { upsert: true });
      const previous = await state.findOneAndUpdate({ _id: storeKey, nextCheckAt: { $lte: now } }, { $set: { nextCheckAt } },
        { returnDocument: 'before', projection: { version: 1, tracksAvailability: 1 } });
      if (!previous) {
        reports.push({ storeKey, status: 'skipped', changed: 0 });
        continue;
      }
      const updates = await readPublishedPriceUpdates(storeKey, previous.tracksAvailability ? previous.version ?? '' : '', now);
      const full = updates?.fullSnapshot;
      if (updates && full) {
        const prior = await state.findOne({ _id: storeKey, nextCheckAt }, { projection: { listedCodes: 1 } });
        // Only a new full list can remove a previously listed product by omission.
        for (const code of prior?.listedCodes ?? []) {
          if (!updates.prices.has(code)) updates.prices.set(code, { inactive: true, source: full.source });
        }
      }
      const changed = updates ? await applyPublishedPriceUpdates(db, storeKey, updates.prices, now) : 0;
      if (updates) {
        const activeCodes = [...updates.prices].filter(([, price]) => price && !('inactive' in price)).map(([code]) => code);
        await state.updateOne({ _id: storeKey, nextCheckAt }, {
          $set: { version: updates.version, tracksAvailability: true,
            ...(full && { listedCodes: [...new Set([...full.codes, ...activeCodes])] }) },
          ...(!full && activeCodes.length > 0 && { $addToSet: { listedCodes: { $each: activeCodes } } })
        });
      }
      reports.push({ storeKey, status: 'checked', changed });
    } catch (error) {
      console.warn(`[catalog] Price refresh failed for ${storeKey}`, errorMessage(error).slice(0, 180));
      reports.push({ storeKey, status: 'unavailable', changed: 0 });
    }
  }
  return reports;
}
