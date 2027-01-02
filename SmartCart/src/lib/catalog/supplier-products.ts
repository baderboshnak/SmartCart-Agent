import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { ramiLevySearchUrl, shufersalCodeCandidates, shufersalProductUrl, shufersalSearchUrl } from '@/lib/checkout/links';
import { ramiLevyOnlineStock, shufersalOnlineStock, shufersalPurchaseLimit } from '@/lib/checkout/stock';
import { COLLECTIONS, collections } from '@/lib/db/mongodb';
import { findProductsByIds } from '@/lib/db/products.repository';
import { getCheckoutConfig } from '@/lib/env';
import { withDeadline } from '@/lib/shared/deadline';
import { errorMessage } from '@/lib/shared/errors';
import { sharedBarcode } from './barcodes';
import { parseRamiLevyDeals, singlePackDeal, type StoreDeal } from './store-deals';

// The product as the store itself shows it online: its name, photo and page. Price-list names are
// abbreviated ("חלב 3% מהדרין שקית 1 ל"); the store's site has the full name and a real photo.
// Checked against the live sites on 2026-11-28:
// - Shufersal: /online/he/p/<code> has <h1 itemprop="name"> and an og:image on Shufersal's Cloudinary.
// - Rami Levy: POST /api/catalog { store, items, itemsBy: "barcode" } returns name and images.small
//   ("/product/<barcode>/small.jpg" on img.rami-levy.co.il) for products its online store sells. The
//   API silently answers empty when called too often, so empty batches are cached only briefly.
//   Checked again on 2026-12-29: it leaves out products the asked store cannot deliver now, even when
//   other stores have them. So a barcode missing from an answer with other products is out of stock.
// Results are cached in MongoDB (supplier_products, TTL index) and in memory.

export interface SupplierProduct {
  /** The store's own product name, or null when its site does not list the product. */
  name: string | null;
  imageUrl: string | null;
  /** True when a catalog listing provided this photo for the exact product. */
  imageFromSupplier?: boolean;
  /** The product's page (or a search) on the store's website. */
  url: string | null;
  online: boolean;
  offer?: {
    /** One pack today, with any sale on a single pack. */
    priceIls: number | null;
    /** The price without that sale, where the website tells it. */
    regularPriceIls?: number;
    stock: 'inStock' | 'outOfStock' | 'unknown';
    checkedAt: string;
    purchaseLimit?: number;
    /** Every running sale, on a website that lists them (Rami Levy). */
    deals?: StoreDeal[];
  };
}

export interface SupplierProductDocument extends SupplierProduct {
  _id: string;
  retailer: string;
  productCode: string;
  fetchedAt: Date;
  expiresAt: Date;
}

const FOUND_TTL_MS = 3 * 60 * 1000;
const MISSING_TTL_MS = 2 * 60 * 1000;
const THROTTLED_TTL_MS = 30 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;
const SHUFERSAL_CONCURRENCY = 6;
const MAX_FETCHES_PER_CALL = 24;
// Rami Levy answers for a whole list in one request.
const MAX_RAMI_LEVY_PER_CALL = 400;
const MEMORY_LIMIT = 2_000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SHUFERSAL_ORIGIN = 'https://www.shufersal.co.il';
const RAMI_LEVY = 'https://www.rami-levy.co.il';
const RAMI_LEVY_IMAGES = 'https://img.rami-levy.co.il';

type Cached = SupplierProduct & { expiresAt: number };
type PhotoDocument = { _id: string; url: string; verifiedAt: Date };
const globalStore = globalThis as typeof globalThis & {
  __smartcartSupplierProducts?: Map<string, Cached>;
  __smartcartSupplierLookups?: Map<string, Promise<Cached>>;
};
const memory = (globalStore.__smartcartSupplierProducts ??= new Map());
const inflight = (globalStore.__smartcartSupplierLookups ??= new Map());

const keyOf = (record: Pick<CatalogRecord, 'retailer' | 'productCode'>) =>
  `offer-v2:${record.retailer}:${record.retailer === 'shufersal' ? 'web' : getCheckoutConfig().ramiLevyDefaultStoreId}:${record.productCode}`;

/** Cross-store photos are safe only for packaged products with a global barcode. */
function sharedPhotoKey(record: CatalogRecord): string | null {
  const barcode = record.package.isWeighted ? null : sharedBarcode(record.productCode);
  return barcode && `gtin:${barcode}`;
}

const photoKey = (record: CatalogRecord) => sharedPhotoKey(record) ?? `offer:${record._id}`;

/** Shufersal and Rami Levy answer with photo, price and stock. Every other chain can only share a photo by barcode. */
function supportsSupplierProduct(record: CatalogRecord, fresh?: boolean): boolean {
  return record.retailer === 'shufersal' || record.retailer === 'rami_levy' || (!fresh && sharedPhotoKey(record) !== null);
}

function verifiedPhoto(record: CatalogRecord, product?: SupplierProduct): string | null {
  if (!product?.imageUrl || !isSupplierPhotoUrl(product.imageUrl)) return null;
  if (record.retailer === 'shufersal' && product.online) return product.imageUrl;
  return product.imageFromSupplier ? product.imageUrl : null;
}

function productPhotos(db: Db) {
  return db.collection<PhotoDocument>(COLLECTIONS.productPhotos);
}

async function savedPhotos(db: Db, records: CatalogRecord[]): Promise<Map<string, string>> {
  if (!records.length) return new Map();
  const ids = [...new Set(records.map(photoKey))];
  const photos = await productPhotos(db).find({ _id: { $in: ids } }).toArray();
  return new Map(photos.flatMap(photo => isSupplierPhotoUrl(photo.url) ? [[photo._id, photo.url]] : []));
}

async function savePhotos(db: Db, records: CatalogRecord[], offers: Map<string, Cached>): Promise<number> {
  const photos = new Map<string, string>();
  for (const record of records) {
    const url = verifiedPhoto(record, offers.get(keyOf(record)));
    if (url) photos.set(photoKey(record), url);
  }
  if (!photos.size) return 0;
  const verifiedAt = new Date();
  await productPhotos(db).bulkWrite([...photos].map(([_id, url]) => ({ updateOne: {
    filter: { _id }, update: { $set: { url, verifiedAt } }, upsert: true
  } })), { ordered: false });
  return photos.size;
}

function remember(key: string, value: Cached): void {
  memory.delete(key);
  if (memory.size >= MEMORY_LIMIT) memory.delete(memory.keys().next().value!);
  memory.set(key, value);
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/giu, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/gu, '"').replace(/&#39;|&apos;/gu, "'").replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&nbsp;/gu, ' ')
    .replace(/&amp;/gu, '&');
}

const cleanText = (html: string) => decodeEntities(html.replace(/<[^>]+>/gu, ' ')).replace(/\s+/gu, ' ').trim();

function metaContent(html: string, property: string): string | null {
  const tag = [...html.matchAll(/<meta\b[^>]*>/giu)].find(([tag]) => new RegExp(`\\bproperty\\s*=\\s*["']${property}["']`, 'iu').test(tag))?.[0];
  return tag?.match(/\bcontent\s*=\s*["']([^"']*)["']/iu)?.[1] ?? null;
}

/** Only images on Shufersal's own media hosts. */
function isShufersalPhoto(url: URL): boolean {
  return (url.hostname === 'res.cloudinary.com' && url.pathname.startsWith('/shufersal/image/upload/')) ||
    (['www.shufersal.co.il', 'media.shufersal.co.il'].includes(url.hostname) && url.pathname.startsWith('/online/medias/'));
}

function usablePhotoUrl(url: URL): boolean {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    !/(?:placeholder|no[-_]?image|logo)/iu.test(url.pathname);
}

function isSupplierPhotoUrl(value: string): boolean {
  const url = URL.parse(value);
  return Boolean(url && usablePhotoUrl(url) && (isShufersalPhoto(url) ||
    (url.origin === RAMI_LEVY_IMAGES && /^\/product\/[\w./-]+$/u.test(url.pathname))));
}

function shufersalImage(html: string): string | null {
  const content = metaContent(html, 'og:image');
  const url = content && URL.parse(decodeEntities(content), SHUFERSAL_ORIGIN);
  return url && usablePhotoUrl(url) && isShufersalPhoto(url) ? url.href : null;
}

export function parseShufersalProductPage(html: string): { name: string | null; imageUrl: string | null } {
  const heading = html.match(/<h1\b[^>]*itemprop\s*=\s*["']name["'][^>]*>([\s\S]*?)<\/h1>/iu)?.[1];
  const title = metaContent(html, 'og:title');
  const name = (heading && cleanText(heading)) || (title && cleanText(title).replace(/\s*\|\s*Shufersal\s*$/iu, '')) || null;
  return { name: name ? name.slice(0, 160) : null, imageUrl: shufersalImage(html) };
}

function offerPrice(value: unknown): number | null {
  const price = typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d{1,2})?$/u.test(value.trim()))
    ? Number(value) : NaN;
  return Number.isFinite(price) && price > 0 ? price : null;
}

export function parseShufersalOffer(html: string): Pick<NonNullable<SupplierProduct['offer']>, 'priceIls' | 'stock'> {
  const tagValue = (property: string, attribute: string) => {
    const tag = html.match(new RegExp(`<(?:meta|span|link)\\b[^>]*\\bitemprop\\s*=\\s*["']${property}["'][^>]*>`, 'iu'))?.[0];
    return tag?.match(new RegExp(`\\b${attribute}\\s*=\\s*["']([^"']+)["']`, 'iu'))?.[1];
  };
  return {
    priceIls: tagValue('priceCurrency', 'content') === 'ILS' ? offerPrice(tagValue('price', 'content')) : null,
    stock: shufersalOnlineStock(html)
  };
}

export function parseRamiLevyOffer(item: { price?: { price?: unknown }; available_in?: unknown }, store: number): Pick<NonNullable<SupplierProduct['offer']>, 'priceIls' | 'stock'> {
  return {
    priceIls: offerPrice(item.price?.price),
    stock: ramiLevyOnlineStock(item.available_in, store)
  };
}

/** The store's website answered, and it does not sell this product now. */
const notSoldOnline = () => ({ priceIls: null, stock: 'outOfStock' as const, checkedAt: new Date().toISOString() });

const fetchShufersal = (record: CatalogRecord, signal?: AbortSignal, backfill = false): Promise<Cached> =>
  withDeadline(REQUEST_TIMEOUT_MS, signal, limited => readShufersalPage(record, limited, backfill));

async function readShufersalPage(record: CatalogRecord, signal: AbortSignal, backfill: boolean): Promise<Cached> {
  let answers = 0;
  let notFound = 0;
  for (const code of shufersalCodeCandidates(record.productCode)) {
    const response = await fetch(shufersalProductUrl(encodeURIComponent(code)), {
      headers: { Accept: 'text/html', 'User-Agent': USER_AGENT },
      signal,
      cache: 'no-store'
    });
    const page = new URL(response.url || shufersalProductUrl(code));
    answers++;
    if (response.status === 404) notFound++;
    if (!response.ok || page.origin !== SHUFERSAL_ORIGIN || !page.pathname.includes('/p/')) {
      // Never await: inside Next.js route handlers a tee'd body's cancel() can wait forever.
      void response.body?.cancel().catch(() => {});
      if (response.status !== 404 && !response.ok) throw new Error(`Shufersal answered HTTP ${response.status}.`);
      continue;
    }
    const html = await response.text();
    const { name, imageUrl } = parseShufersalProductPage(html);
    if (backfill && !name && !imageUrl) throw new Error('Shufersal did not return a product page.');
    const limit = shufersalPurchaseLimit(html);
    const offer = { ...parseShufersalOffer(html), checkedAt: new Date().toISOString(), ...(limit !== undefined && { purchaseLimit: limit }) };
    return { name, imageUrl, url: page.href, online: true, offer, expiresAt: Date.now() + FOUND_TTL_MS };
  }
  return { name: null, imageUrl: null, url: shufersalSearchUrl(record.name), online: false,
    // Any other answer (a redirect, a block page) does not prove the product is gone.
    ...(answers > 0 && notFound === answers ? { offer: notSoldOnline() } : {}), expiresAt: Date.now() + MISSING_TTL_MS };
}

const fetchRamiLevy = (records: CatalogRecord[], signal?: AbortSignal, backfill = false): Promise<Map<string, Cached>> =>
  withDeadline(REQUEST_TIMEOUT_MS, signal, limited => readRamiLevyCatalog(records, limited, backfill));

async function readRamiLevyCatalog(records: CatalogRecord[], signal: AbortSignal, backfill: boolean): Promise<Map<string, Cached>> {
  const barcodes = [...new Set(records.map(record => record.productCode.replace(/^0+/u, '')).filter(code => /^\d{1,18}$/u.test(code)))];
  const found = new Map<string, { name: string; image: string | null; offer: NonNullable<SupplierProduct['offer']> }>();
  const store = getCheckoutConfig().ramiLevyDefaultStoreId;
  if (barcodes.length) {
    const response = await fetch(`${RAMI_LEVY}/api/catalog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Locale: 'he', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ store, items: barcodes.join(','), itemsBy: 'barcode', size: barcodes.length + 20 }),
      signal,
      cache: 'no-store'
    });
    if (!response.ok) throw new Error(`Rami Levy answered HTTP ${response.status}.`);
    const data = await response.json() as { data?: Array<{ barcode: number | string; name?: string; images?: { small?: string }; price?: { price?: unknown }; available_in?: unknown; sale?: unknown }> };
    if (backfill && !Array.isArray(data.data)) throw new Error('Rami Levy did not return a catalog listing.');
    for (const item of data.data ?? []) {
      const barcode = String(item.barcode).replace(/^0+/u, '');
      const small = item.images?.small;
      if (item.name) {
        const now = new Date();
        const offer = parseRamiLevyOffer(item, store);
        const deals = Array.isArray(item.sale) ? parseRamiLevyDeals(item.sale, now) : undefined;
        const sale = offer.priceIls === null ? undefined : singlePackDeal(deals ?? [], offer.priceIls);
        const image = typeof small === 'string' && small.startsWith('/product/') ? `${RAMI_LEVY_IMAGES}${small}` : null;
        found.set(barcode, { name: item.name.trim().slice(0, 160), image: image && isSupplierPhotoUrl(image) ? image : null,
          offer: { ...offer, ...(sale ? { priceIls: sale.totalIls, regularPriceIls: offer.priceIls! } : {}), checkedAt: now.toISOString(), ...(deals ? { deals } : {}) } });
      }
    }
  }
  const missingTtl = !found.size && barcodes.length >= 3 ? THROTTLED_TTL_MS : MISSING_TTL_MS;
  const result = new Map<string, Cached>();
  for (const record of records) {
    const barcode = record.productCode.replace(/^0+/u, '');
    const hit = found.get(barcode);
    if (record.retailer !== 'rami_levy') {
      const imageUrl = hit?.image ?? null;
      result.set(keyOf(record), { name: null, imageUrl, ...(imageUrl ? { imageFromSupplier: true } : {}),
        url: null, online: false, expiresAt: Date.now() + (imageUrl ? FOUND_TTL_MS : missingTtl) });
      continue;
    }
    result.set(keyOf(record), hit
      ? { name: hit.name, imageUrl: hit.image ?? `${RAMI_LEVY_IMAGES}/product/${barcode}/small.jpg`, imageFromSupplier: Boolean(hit.image),
          url: ramiLevySearchUrl(barcode), online: true, offer: hit.offer, expiresAt: Date.now() + FOUND_TTL_MS }
      : {
          name: null,
          imageUrl: /^\d{1,18}$/u.test(barcode) ? `${RAMI_LEVY_IMAGES}/product/${barcode}/small.jpg` : null,
          url: ramiLevySearchUrl(record.name),
          online: false,
          ...(found.size && barcodes.includes(barcode) ? { offer: notSoldOnline() } : {}),
          expiresAt: Date.now() + missingTtl
        });
  }
  return result;
}

async function fetchMissing(records: CatalogRecord[], signal?: AbortSignal, backfill = false): Promise<Map<string, Cached>> {
  const result = new Map<string, Cached>();
  const shufersal = records.filter(record => record.retailer === 'shufersal');
  const ramiLevy = records.filter(record => record.retailer !== 'shufersal');
  const jobs: Array<Promise<void>> = [];
  if (ramiLevy.length) {
    jobs.push(fetchRamiLevy(ramiLevy, signal, backfill).then(found => { for (const [key, value] of found) result.set(key, value); }));
  }
  let next = 0;
  const worker = async () => {
    while (next < shufersal.length && !signal?.aborted) {
      const record = shufersal[next++]!;
      try {
        result.set(keyOf(record), await fetchShufersal(record, signal, backfill));
      } catch (error) {
        if (backfill) throw error;
        if (!signal?.aborted) console.warn('[catalog] Shufersal product page failed', errorMessage(error).slice(0, 120));
      }
    }
  };
  jobs.push(...Array.from({ length: Math.min(SHUFERSAL_CONCURRENCY, shufersal.length) }, worker));
  const settled = await Promise.allSettled(jobs);
  for (const outcome of settled) if (outcome.status === 'rejected') {
    if (backfill) throw outcome.reason;
    if (!signal?.aborted) console.warn('[catalog] Supplier lookup failed', errorMessage(outcome.reason).slice(0, 120));
  }
  return result;
}

/** Shufersal needs a request per product; Rami Levy answers for many at once. */
function withinFetchLimits<T>(entries: T[], record: (entry: T) => CatalogRecord): T[] {
  let pages = 0;
  let listed = 0;
  return entries.filter(entry => record(entry).retailer === 'shufersal'
    ? pages++ < MAX_FETCHES_PER_CALL : listed++ < MAX_RAMI_LEVY_PER_CALL);
}

const publicView = ({ name, imageUrl, imageFromSupplier, url, online, offer }: SupplierProduct): SupplierProduct => ({
  name, imageUrl, url, online, ...(imageFromSupplier !== undefined ? { imageFromSupplier } : {}), ...(offer ? { offer } : {})
});

/** Fetch missing verified photos without updating the stock and price cache. */
export async function backfillSupplierPhotos(db: Db, records: CatalogRecord[], signal?: AbortSignal): Promise<{ lookedUp: number; saved: number }> {
  if (withinFetchLimits(records, record => record).length < records.length) {
    throw new Error(`Photo backfill accepts at most ${MAX_FETCHES_PER_CALL} Shufersal and ${MAX_RAMI_LEVY_PER_CALL} other products per batch.`);
  }
  const candidates = records.filter(record => supportsSupplierProduct(record));
  const known = await savedPhotos(db, candidates);
  const missing = candidates.filter(record => !known.has(photoKey(record)));
  if (!missing.length) return { lookedUp: 0, saved: 0 };
  const offers = await fetchMissing(missing, signal, true);
  signal?.throwIfAborted();
  return { lookedUp: missing.length, saved: await savePhotos(db, missing, offers) };
}

/** The image endpoint can use a saved photo without making a retailer request. */
export async function supplierPhotoUrl(db: Db, id: string): Promise<string | null> {
  const record = (await findProductsByIds(db, [id])).get(id);
  if (!record || !supportsSupplierProduct(record)) return null;
  const photo = (await savedPhotos(db, [record]).catch(() => new Map<string, string>())).get(photoKey(record));
  return photo ?? (await supplierProducts(db, [id]))[id]?.imageUrl ?? null;
}

/**
 * Supplier details or a barcode-matched photo by catalog id. Unknown ids are left out.
 * With saveLater the answer does not wait for MongoDB: saving 100 offers takes longer than fetching them.
 */
export async function supplierProducts(db: Db, ids: string[], options?: { signal?: AbortSignal; fresh?: boolean; saveLater?: boolean }): Promise<Record<string, SupplierProduct>> {
  const records = [...(await findProductsByIds(db, ids)).values()].filter(record => supportsSupplierProduct(record, options?.fresh));
  if (options?.fresh) {
    const offers = await fetchMissing(withinFetchLimits(records, record => record), options.signal);
    return Object.fromEntries(records.flatMap(record => {
      const offer = offers.get(keyOf(record));
      return offer ? [[record._id, publicView(offer)]] : [];
    }));
  }
  const now = Date.now();
  const byKey = new Map<string, Cached>();
  const wanted = new Map<string, CatalogRecord>();
  for (const record of records) {
    const key = keyOf(record);
    const cached = memory.get(key);
    if (cached && cached.expiresAt > now) byKey.set(key, cached);
    else wanted.set(key, record);
  }

  if (wanted.size) {
    const stored = await collections.supplierProducts(db).find({ _id: { $in: [...wanted.keys()] }, expiresAt: { $gt: new Date() } }).toArray();
    for (const document of stored) {
      const value: Cached = { ...publicView(document), expiresAt: document.expiresAt.getTime() };
      byKey.set(document._id, value);
      remember(document._id, value);
      wanted.delete(document._id);
    }
  }

  // Fetch what is still missing; requests already running for the same products are shared.
  const toFetch = withinFetchLimits([...wanted.entries()].filter(([key]) => !inflight.has(key)), ([, record]) => record);
  if (toFetch.length) {
    const batch = fetchMissing(toFetch.map(([, record]) => record), options?.signal);
    for (const [key] of toFetch) {
      const single = batch.then(found => {
        const value = found.get(key);
        if (!value) throw new Error('not fetched');
        return value;
      });
      single.catch(() => {}).finally(() => inflight.delete(key));
      inflight.set(key, single);
    }
    const found = await batch.catch(() => new Map<string, Cached>());
    if (found.size) {
      const cacheOffers = collections.supplierProducts(db).bulkWrite([...found].map(([key, value]) => {
        const record = wanted.get(key)!;
        const document: SupplierProductDocument = {
          _id: key, retailer: record.retailer, productCode: record.productCode, ...publicView(value),
          fetchedAt: new Date(), expiresAt: new Date(value.expiresAt)
        };
        return { replaceOne: { filter: { _id: key }, replacement: document, upsert: true } };
      }), { ordered: false }).catch(error => console.warn('[catalog] Could not cache supplier products', errorMessage(error).slice(0, 120)));
      const saved = Promise.all([cacheOffers, savePhotos(db, toFetch.map(([, record]) => record), found)
        .catch(error => console.warn('[catalog] Could not save product photos', errorMessage(error).slice(0, 120)))]);
      if (!options?.saveLater) await saved;
    }
    for (const [key, value] of found) {
      byKey.set(key, value);
      remember(key, value);
    }
  }
  for (const [key] of wanted) {
    if (byKey.has(key)) continue;
    const pending = inflight.get(key);
    if (pending) {
      const value = await withDeadline<Cached>(REQUEST_TIMEOUT_MS, options?.signal, () => pending).catch(() => null);
      if (value) byKey.set(key, value);
    }
  }

  const missingPhotos = records.filter(record => !verifiedPhoto(record, byKey.get(keyOf(record))));
  const photos = await savedPhotos(db, missingPhotos)
    .catch(error => {
      console.warn('[catalog] Could not read product photos', errorMessage(error).slice(0, 120));
      return new Map<string, string>();
    });
  const result: Record<string, SupplierProduct> = {};
  for (const record of records) {
    const value = byKey.get(keyOf(record));
    const photo = photos.get(photoKey(record));
    if (photo) {
      result[record._id] = { ...(value ? publicView(value) : { name: null, url: null, online: false }),
        imageUrl: photo, imageFromSupplier: true };
    } else if (value) result[record._id] = publicView(value);
  }
  return result;
}
