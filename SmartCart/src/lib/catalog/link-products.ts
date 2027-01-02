import type { AnyBulkWriteOperation, Db } from 'mongodb';
import { setImmediate as breathe } from 'node:timers/promises';
import { productWords, writtenOut } from '@engine/smartcart-search.mjs';
import { collections } from '@/lib/db/mongodb';
import { createLimiter } from '@/lib/shopping/limiter';
import type { ProductDocument } from './normalize';
import { barcodeDetails, type BarcodeDetails, type ListedProduct } from './product-links';
import { PRODUCTION_STORES } from './production-stores';

// Gives every product the name, maker, size and search words that the lists of all stores agree on.

/** Barcodes read and saved together. */
const CHUNK = 300;
/** Chunks under way at the same time. Most of their time is waiting for the database. */
const PARALLEL_CHUNKS = 3;
/** A price under this share of what the other stores ask is a mistake in the list. */
const UNBELIEVABLE_SHARE = 0.2;

const LINK_FIELDS = {
  retailer: 1, storeKey: 1, name: 1, manufacturer: 1, package: 1, barcode: 1,
  'pricing.listedPriceIls': 1, 'source.description': 1, 'source.doubtfulSize': 1, catalog: 1
} as const;
type LinkedProduct = Pick<ProductDocument, '_id' | 'retailer' | 'storeKey' | 'name' | 'manufacturer' | 'package' | 'barcode' | 'pricing' | 'source' | 'catalog'>;

const listedProduct = ({ retailer, name, manufacturer, package: size, source }: LinkedProduct): ListedProduct => ({
  retailer, name, package: size,
  ...(typeof source?.description === 'string' ? { description: source.description } : {}),
  ...(manufacturer?.name ? { manufacturer: manufacturer.name } : {}),
  ...(source?.doubtfulSize ? { doubtfulSize: true } : {})
});

/** Produce, meat and cheese by weight have a name and a maker, and always a price per kilogram. */
function weighedDetails(product: LinkedProduct): BarcodeDetails {
  const { name, description, manufacturer } = listedProduct(product);
  return { name: writtenOut(name), searchTokens: productWords([name, ...(description ? [description] : [])], manufacturer ? [manufacturer] : []) };
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

function linkOperation(product: LinkedProduct, details: BarcodeDetails, otherPrices: number[]): AnyBulkWriteOperation<ProductDocument> {
  const size = details.package;
  const linked = {
    ...(details.name !== product.name ? { name: details.name } : {}),
    ...(details.manufacturer && details.manufacturer !== product.manufacturer?.name ? { manufacturer: details.manufacturer } : {}),
    ...(size && (size.quantity !== product.package.quantity || size.unit !== product.package.unit) ? { package: size } : {})
  };
  const held = otherPrices.length >= 2 && product.pricing.listedPriceIls < median(otherPrices) * UNBELIEVABLE_SHARE;
  const keep = Object.keys(linked).length > 0;
  return { updateOne: { filter: { _id: product._id }, update: {
    $set: { searchTokens: details.searchTokens, ...(keep ? { linked } : {}), ...(held ? { 'catalog.held': true as const } : {}) },
    $unset: { 'catalog.relink': '', ...(keep ? {} : { linked: '' }), ...(held ? {} : { 'catalog.held': '' }) }
  } } };
}

/** What changes for the products of one barcode, or for one product without a barcode. */
function linkOperations(products: LinkedProduct[]): AnyBulkWriteOperation<ProductDocument>[] {
  // What a store no longer sells describes the product as it was, and only helps when no store sells it.
  const sold = products.filter(product => !product.catalog.inactive);
  const details = products[0]!.package.isWeighted ? weighedDetails(products[0]!) : barcodeDetails((sold.length ? sold : products).map(listedProduct));
  return products.map(product => linkOperation(product, details,
    sold.filter(other => other.storeKey !== product.storeKey).map(other => other.pricing.listedPriceIls)));
}

/**
 * Read the lists side by side again for every new or changed product. Products wait with a mark, so a
 * run that stops halfway is finished by the next one. Returns the number of products written.
 */
export async function linkProducts(db: Db, onProgress: (done: number, total: number) => void = () => {}): Promise<number> {
  const products = collections.products(db);
  const barcodes = new Set<string>();
  const own: string[] = [];
  for await (const { _id, barcode } of products.find({ 'catalog.relink': true, storeKey: { $in: [...PRODUCTION_STORES] } }, { projection: { barcode: 1 } })) {
    if (barcode) barcodes.add(barcode);
    else own.push(_id);
  }
  const chunks = [[...barcodes], own].flatMap((keys, kind) =>
    Array.from({ length: Math.ceil(keys.length / CHUNK) }, (_, index) => ({ field: kind ? '_id' as const : 'barcode' as const, keys: keys.slice(index * CHUNK, (index + 1) * CHUNK) })));
  let written = 0, done = 0;
  const limit = createLimiter(PARALLEL_CHUNKS);
  await Promise.all(chunks.map(({ field, keys }) => limit.run(async () => {
    const groups = new Map<string, LinkedProduct[]>();
    for (const row of await products.find<LinkedProduct>({ [field]: { $in: keys }, storeKey: { $in: [...PRODUCTION_STORES] } }, { projection: LINK_FIELDS }).toArray()) {
      const key = row[field]!;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const operations: AnyBulkWriteOperation<ProductDocument>[] = [];
    for (const group of groups.values()) {
      operations.push(...linkOperations(group));
      // Reading one barcode takes about a millisecond; customers of this server wait at most for a few.
      if (operations.length % 10 === 0) await breathe();
    }
    const saved = operations.length ? (await products.bulkWrite(operations, { ordered: false })).matchedCount : 0;
    written += saved;
    onProgress(done += keys.length, barcodes.size + own.length);
  })));
  return written;
}
