import { isDeepStrictEqual } from 'node:util';
import type { AnyBulkWriteOperation, Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { collections } from '@/lib/db/mongodb';
import { errorMessage } from '@/lib/shared/errors';
import type { StoreDocument, StoreRefresh } from '@/lib/shared/types';
import { createLimiter } from '@/lib/shopping/limiter';
import { normalizedBarcode } from './barcodes';
import { linkProducts } from './link-products';
import { contentHash, packageBarcode, storeDisplayName, toCatalogRecord, toProductDocument, type ProductDocument } from './normalize';
import { PRICES_OLD_AFTER_MS, PRODUCTION_STORES } from './production-stores';
import { readPublishedPriceUpdates, type PublishedDetails, type PublishedPriceUpdate } from './published-price-updates';
import { dealsForProduct, readPublishedSales, type PublishedDeal } from './published-sales';
import { listStoreFiles, storeFileDetails, versionTime, type PublishedSource } from './store-files';

// Keeps the products of every store as its chain publishes them: prices, names, sizes, sales, new products
// and those it stopped selling.

export const PRICE_REFRESH_INTERVAL_MS = 15 * 60_000;
/** Stores refreshed side by side. Each can download a full price list, so they do not all run at once. */
const PARALLEL_STORES = 3;
const BATCH = 500;
/**
 * Raise it when more is read from a price list or products get other search words (productWords). Every
 * store then reads its full list once more, and all its products are read side by side again.
 */
const CATALOG_FORMAT = 1;
/** A full list without this many products of the store is more likely broken than true. */
const BELIEVABLE_LOSS = { share: 0.2, products: 50 };

/** Leaves out what an update does not compare. */
const STORED_FIELDS = { searchTokens: 0, linked: 0, dataQuality: 0, importedAt: 0, updatedAt: 0 } as const;
type PriceList = Map<string, PublishedPriceUpdate | null>;

/** The original record with what the newest list says about the product. */
function described(record: CatalogRecord, details: PublishedDetails): CatalogRecord {
  const { description: _description, doubtfulSize: _doubtfulSize, ...source } = record.source ?? {};
  const { manufacturer: _manufacturer, ...rest } = record;
  return {
    ...rest, name: details.name, package: details.package,
    ...(details.manufacturer ? { manufacturer: details.manufacturer } : {}),
    source: {
      ...source,
      ...(details.description ? { description: details.description } : {}),
      ...(details.doubtfulSize ? { doubtfulSize: true } : {})
    }
  };
}

const describedFields = ({ name, manufacturer, package: size, source }: CatalogRecord) =>
  [name, manufacturer ?? null, size, source?.description ?? null, source?.doubtfulSize ?? false];

function priceChange(product: ProductDocument, price: PublishedPriceUpdate, now: Date): AnyBulkWriteOperation<ProductDocument> | null {
  if (product.snapshotDate && product.snapshotDate > price.source.date) return null;
  const { priceFile, priceFileVersion } = product.source ?? {};
  const read = typeof priceFileVersion === 'string' ? priceFileVersion :
    typeof priceFile === 'string' ? storeFileDetails(priceFile, product.storeKey, 'price')?.version : undefined;
  if (read && read > price.source.version) return null;
  const filter = { _id: product._id, 'catalog.contentHash': product.catalog.contentHash };
  const stored = toCatalogRecord(product);
  if ('inactive' in price) {
    if (product.catalog.inactive) return null;
    const source = { ...stored.source, priceFileVersion: price.source.version, availabilityFile: price.source.name };
    return { updateOne: { filter, update: { $set: {
      'catalog.inactive': true, 'catalog.contentHash': contentHash({ ...stored, source }), source, updatedAt: now
    } } } };
  }

  // A row without a name only carries a price, which means nothing for another way of selling.
  if (!price.details && price.weighted !== product.package.isWeighted) return null;
  const record = price.details ? described(stored, price.details) : stored;
  const renamed = !isDeepStrictEqual(describedFields(record), describedFields(stored));
  const repriced = record.pricing.listedPriceIls !== price.priceIls;
  // Saved before products got a barcode of their own, or when it was read in another way.
  const recoded = packageBarcode(record) !== (product.barcode ?? null);
  if (!renamed && !recoded && !repriced && !product.catalog.inactive) return null;
  // A price far below the last one is compared with the other stores before anybody sees it.
  const suspicious = price.priceIls < record.pricing.listedPriceIls * 0.3 || product.catalog.held;
  record.pricing = { ...record.pricing, listedPriceIls: price.priceIls };
  record.snapshotDate = price.source.date;
  record.priceUpdatedAt = price.updatedAt ?? versionTime(price.source.version);
  const { availabilityFile: _availabilityFile, ...source } = record.source ?? {};
  record.source = { ...source, priceFile: price.source.name, priceFileVersion: price.source.version };
  const { name, manufacturer, package: size, barcode } = toProductDocument(record, { ...product.catalog, now });
  return { updateOne: { filter, update: {
    $set: {
      name, package: size, ...(manufacturer ? { manufacturer } : {}), ...(barcode ? { barcode } : {}),
      'pricing.listedPriceIls': price.priceIls, 'pricing.listedPriceCents': Math.round(price.priceIls * 100),
      'catalog.contentHash': contentHash(record), snapshotDate: record.snapshotDate, priceUpdatedAt: record.priceUpdatedAt,
      source: record.source, updatedAt: now,
      ...(renamed || recoded || product.catalog.inactive || suspicious ? { 'catalog.relink': true as const } : {})
    },
    $unset: {
      'catalog.inactive': '', ...(manufacturer ? {} : { manufacturer: '' }), ...(barcode ? {} : { barcode: '' }),
      ...(repriced ? { website: '' } : {})
    }
  } } };
}

/** A product the store has not sold before. */
function newProduct(storeKey: string, price: PublishedPriceUpdate | null, now: Date): ProductDocument | null {
  if (!price || 'inactive' in price || !price.details) return null;
  const [retailer, chainId, subChainId, storeId] = storeKey.split(':') as [string, string, string, string];
  const { productCode } = price.details;
  const record: CatalogRecord = described({
    _id: `${storeKey}:${productCode}`, retailer, chainId, subChainId, storeId, productCode,
    name: '', package: price.details.package, pricing: { listedPriceIls: price.priceIls },
    priceUpdatedAt: price.updatedAt ?? versionTime(price.source.version), snapshotDate: price.source.date,
    source: { priceFile: price.source.name, priceFileVersion: price.source.version }
  }, price.details);
  return toProductDocument(record, { sourceFile: price.source.name, sourceSha256: '', now });
}

export interface PriceChanges {
  added: number;
  changed: number;
  hidden: number;
  /** Products that the full list leaves out, when that is too many to believe. They stay. */
  missing?: number;
}

/**
 * Bring a store's products in line with its price list. With `listed`, the codes on a new full list,
 * products that are not on it disappear from the store.
 */
export async function applyPublishedPriceUpdates(db: Db, storeKey: string, prices: PriceList,
  { listed, believeShortList = false, now = new Date() }: { listed?: { codes: Iterable<string>; source: PublishedSource }; believeShortList?: boolean; now?: Date } = {}): Promise<PriceChanges> {
  if (!prices.size) return { added: 0, changed: 0, hidden: 0 };
  const products = collections.products(db);
  const codes = new Set(listed?.codes);
  for (const [code, price] of prices) if (price && !('inactive' in price)) codes.add(code);
  // A short update reads only its own products, which some lists write with zeros in front.
  const productCodes = listed || prices.size > 250 ? undefined : [...prices.keys()].flatMap(code =>
    Array.from({ length: 19 - code.length }, (_, padding) => code.padStart(code.length + padding, '0')));
  const operations: AnyBulkWriteOperation<ProductDocument>[] = [];
  const known = new Set<string>();
  const missing: ProductDocument[] = [];
  let changed = 0, sold = 0;
  const save = async () => {
    const batch = operations.splice(0);
    const result = await products.bulkWrite(batch, { ordered: false });
    if (result.matchedCount !== batch.length) throw new Error('Catalog prices changed during the refresh.');
    changed += result.modifiedCount;
  };
  for await (const product of products.find({ storeKey, ...(productCodes && { productCode: { $in: productCodes } }) }, { projection: STORED_FIELDS })) {
    const code = normalizedBarcode(product.productCode);
    known.add(code);
    if (!product.catalog.inactive) sold++;
    const price = prices.get(code);
    const operation = price ? priceChange(product, price, now) : null;
    if (operation) operations.push(operation);
    else if (listed && !product.catalog.inactive && !codes.has(code)) missing.push(product);
    if (operations.length >= BATCH) await save();
  }
  if (operations.length) await save();

  const tooShort = missing.length > Math.max(BELIEVABLE_LOSS.products, sold * BELIEVABLE_LOSS.share) && !believeShortList;
  const updated = changed;
  if (listed && !tooShort) {
    for (const product of missing) {
      const operation = priceChange(product, { inactive: true, source: listed.source }, now);
      if (operation) operations.push(operation);
      if (operations.length >= BATCH) await save();
    }
    if (operations.length) await save();
  }

  const added = [...prices].flatMap(([code, price]) => known.has(code) ? [] : newProduct(storeKey, price, now) ?? []);
  for (let offset = 0; offset < added.length; offset += BATCH) await products.insertMany(added.slice(offset, offset + BATCH), { ordered: false });
  return { added: added.length, changed: updated, hidden: changed - updated, ...(listed && tooShort ? { missing: missing.length } : {}) };
}

/** Save the sales on their products and remove those that ended. Returns the number of products changed. */
async function applyPublishedSales(db: Db, storeKey: string, sales: Map<string, PublishedDeal[]>): Promise<number> {
  const products = collections.products(db);
  const operations: AnyBulkWriteOperation<ProductDocument>[] = [];
  let changed = 0;
  const save = async () => { changed += (await products.bulkWrite(operations.splice(0), { ordered: false })).modifiedCount; };
  const rows = products.find<Pick<ProductDocument, '_id' | 'productCode' | 'package' | 'pricing' | 'deals'>>({ storeKey },
    { projection: { productCode: 1, 'package.isWeighted': 1, 'pricing.listedPriceIls': 1, deals: 1 } });
  for await (const { _id, productCode, package: { isWeighted }, pricing, deals: saved = [] } of rows) {
    const deals = dealsForProduct(sales.get(normalizedBarcode(productCode)) ?? [], pricing.listedPriceIls, isWeighted);
    if (isDeepStrictEqual(deals, saved)) continue;
    // A price read from the website before the sale changed is no longer true.
    operations.push({ updateOne: { filter: { _id }, update: deals.length ? { $set: { deals }, $unset: { website: '' } } : { $unset: { deals: '', website: '' } } } });
    if (operations.length >= BATCH) await save();
  }
  if (operations.length) await save();
  return changed;
}

/** The store's entry in the store list: how many products it sells now, and the day of its prices. */
async function updateStoreSummary(db: Db, storeKey: string, version: string, now: Date): Promise<void> {
  const products = collections.products(db);
  const sold = { storeKey, 'catalog.inactive': null };
  const [productCount, weightedProductCount] = await Promise.all([products.countDocuments(sold), products.countDocuments({ ...sold, 'package.isWeighted': true })]);
  const date = versionTime(version);
  await collections.stores(db).updateOne({ _id: storeKey },
    { $set: { productCount, weightedProductCount, snapshotDates: [date.slice(0, 10)], priceUpdatedAtRange: { min: date, max: date }, updatedAt: now } });
}

/** A store whose price list was never read. */
function newStore(storeKey: string, now: Date): Omit<StoreDocument, '_id'> {
  const [retailer, chainId, subChainId, storeId] = storeKey.split(':') as [string, string, string, string];
  return {
    retailer, chainId, subChainId, storeId, displayName: storeDisplayName(retailer, storeId),
    displayNameSource: 'DERIVED_FROM_RETAILER_AND_STORE_ID', productCount: 0, weightedProductCount: 0,
    snapshotDates: [], priceUpdatedAtRange: { min: null, max: null }, importedAt: now, updatedAt: now
  };
}

export interface StoreRefreshReport extends Partial<PriceChanges> {
  storeKey: string;
  status: 'checked' | 'skipped' | 'failed';
  /** Products whose sales changed. */
  sales?: number;
  reason?: string;
}

/** Read what a store published since the last check. Every result is saved, also a failed one. */
export async function refreshStore(db: Db, storeKey: string, now = new Date()): Promise<StoreRefreshReport> {
  const stores = collections.stores(db);
  const nextCheckAt = new Date(now.getTime() + PRICE_REFRESH_INTERVAL_MS);
  // A server that takes over the store later moves this time, and then nothing more is saved here.
  const claim = { _id: storeKey, 'refresh.nextCheckAt': nextCheckAt };
  let checkedAt: Date | undefined;
  try {
    await stores.updateOne({ _id: storeKey }, { $setOnInsert: newStore(storeKey, now) }, { upsert: true });
    const store = await stores.findOneAndUpdate({ _id: storeKey, 'refresh.nextCheckAt': { $not: { $gt: now } } },
      { $set: { 'refresh.nextCheckAt': nextCheckAt } }, { returnDocument: 'before' });
    if (!store) return { storeKey, status: 'skipped' };
    const previous: Partial<StoreRefresh> = store.refresh ?? {};
    checkedAt = previous.checkedAt;
    const current = previous.format === CATALOG_FORMAT;
    const listing = await listStoreFiles(storeKey, now);
    const updates = await readPublishedPriceUpdates(storeKey, current ? previous.version ?? '' : '', now, listing);
    const full = updates?.fullSnapshot;
    const changes: PriceChanges = updates ? await applyPublishedPriceUpdates(db, storeKey, updates.prices, {
      now, ...(full ? { listed: full } : {}), believeShortList: Boolean(full && previous.shortList && previous.shortList.date < full.source.date)
    }) : { added: 0, changed: 0, hidden: 0 };
    if (changes.missing) console.warn(`[catalog] The full list of ${storeKey} leaves out ${changes.missing} products. They stay until another day's list agrees.`);
    if (updates) {
      if (!current) await collections.products(db).updateMany({ storeKey, 'catalog.inactive': null }, { $set: { 'catalog.relink': true } });
      // A short list keeps its first date until a complete one follows.
      const shortList = changes.missing ? { date: previous.shortList?.date ?? full!.source.date, missing: changes.missing } : undefined;
      await stores.updateOne(claim, {
        $set: { 'refresh.version': updates.version, 'refresh.format': CATALOG_FORMAT, ...(shortList ? { 'refresh.shortList': shortList } : {}) },
        ...(full && !shortList ? { $unset: { 'refresh.shortList': '' } } : {})
      });
      await updateStoreSummary(db, storeKey, updates.version, now);
    }
    // New prices can change which sales make sense, so a full list reads the sales again.
    const sales = await readPublishedSales(storeKey, full || !current ? '' : previous.salesVersion ?? '', listing, now);
    const onSale = sales ? await applyPublishedSales(db, storeKey, sales.deals) : 0;
    await stores.updateOne(claim, {
      $set: { 'refresh.checkedAt': new Date(), ...(sales ? { 'refresh.salesVersion': sales.version } : {}) }, $unset: { 'refresh.failure': '' }
    });
    return { storeKey, status: 'checked', ...changes, sales: onSale };
  } catch (error) {
    const reason = errorMessage(error).slice(0, 180);
    const old = checkedAt && now.getTime() - checkedAt.getTime() > PRICES_OLD_AFTER_MS;
    console.warn(`[catalog] Price refresh failed for ${storeKey}${old ? `, whose prices were last read on ${checkedAt!.toISOString()}` : ''}:`, reason);
    await stores.updateOne({ _id: storeKey }, { $set: { 'refresh.failure': { at: new Date(), reason } } }).catch(() => {});
    return { storeKey, status: 'failed', reason };
  }
}

export async function refreshPublishedPrices(db: Db): Promise<StoreRefreshReport[]> {
  const limit = createLimiter(PARALLEL_STORES);
  const reports = await Promise.all(PRODUCTION_STORES.map(storeKey => limit.run(() => refreshStore(db, storeKey))));
  await linkProducts(db);
  return reports;
}
