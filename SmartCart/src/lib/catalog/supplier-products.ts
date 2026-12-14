import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { ramiLevySearchUrl, shufersalCodeCandidates, shufersalProductUrl, shufersalSearchUrl } from '@/lib/checkout/links';
import { ramiLevyOnlineStock, shufersalOnlineStock, shufersalPurchaseLimit } from '@/lib/checkout/stock';
import { collections } from '@/lib/db/mongodb';
import { findProductsByIds } from '@/lib/db/products.repository';
import { getCheckoutConfig } from '@/lib/env';
import { errorMessage } from '@/lib/shared/errors';
import { parseRamiBundlePromotions, type BundlePromotion } from './bundle-promotions';

// The product as the store itself shows it online: its name, photo and page. Price-list names are
// abbreviated ("חלב 3% מהדרין שקית 1 ל"); the store's site has the full name and a real photo.
// Checked against the live sites on 2026-11-28:
// - Shufersal: /online/he/p/<code> has <h1 itemprop="name"> and an og:image on Shufersal's Cloudinary.
// - Rami Levy: POST /api/catalog { store, items, itemsBy: "barcode" } returns name and images.small
//   ("/product/<barcode>/small.jpg" on img.rami-levy.co.il) for products its online store sells. The
//   API silently answers empty when called too often, so empty batches are cached only briefly.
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
    priceIls: number | null;
    stock: 'inStock' | 'outOfStock' | 'unknown';
    checkedAt: string;
    purchaseLimit?: number;
    bundles?: BundlePromotion[];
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
const SHUFERSAL_CONCURRENCY = 4;
const MAX_FETCHES_PER_CALL = 24;
const MEMORY_LIMIT = 2_000;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SHUFERSAL_ORIGIN = 'https://www.shufersal.co.il';
const RAMI_LEVY = 'https://www.rami-levy.co.il';
const RAMI_LEVY_IMAGES = 'https://img.rami-levy.co.il';

type Cached = SupplierProduct & { expiresAt: number };
const globalStore = globalThis as typeof globalThis & {
  __smartcartSupplierProducts?: Map<string, Cached>;
  __smartcartSupplierInflight?: Map<string, Promise<Cached>>;
};
const memory = (globalStore.__smartcartSupplierProducts ??= new Map());
const inflight = (globalStore.__smartcartSupplierInflight ??= new Map());

const keyOf = (record: Pick<CatalogRecord, 'retailer' | 'productCode'>) =>
  `offer-v1:${record.retailer}:${record.retailer === 'shufersal' ? 'web' : getCheckoutConfig().ramiLevyDefaultStoreId}:${record.productCode}`;

/** Cross-store photos are safe only for packaged products with a global barcode. */
function canMatchPhotoAcrossStores(record: CatalogRecord): boolean {
  if (record.package.isWeighted) return false;
  const code = record.productCode.replace(/^0+/u, '').padStart(13, '0');
  if (!/^\d{13}$/u.test(code) || /^(?:000|02|04|2)/u.test(code)) return false;
  return [...code].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) % 10 === 0;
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
function shufersalImage(html: string): string | null {
  const content = metaContent(html, 'og:image');
  if (!content) return null;
  const url = new URL(decodeEntities(content), SHUFERSAL_ORIGIN);
  if (url.protocol !== 'https:' || /(?:placeholder|no[-_]?image|logo)/iu.test(url.pathname)) return null;
  const cloud = url.hostname === 'res.cloudinary.com' && url.pathname.startsWith('/shufersal/image/upload/');
  const media = ['www.shufersal.co.il', 'media.shufersal.co.il'].includes(url.hostname) && url.pathname.startsWith('/online/medias/');
  return cloud || media ? url.href : null;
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

async function fetchShufersal(record: CatalogRecord, signal?: AbortSignal): Promise<Cached> {
  for (const code of shufersalCodeCandidates(record.productCode)) {
    const response = await fetch(shufersalProductUrl(encodeURIComponent(code)), {
      headers: { Accept: 'text/html', 'User-Agent': USER_AGENT },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: 'no-store'
    });
    const page = new URL(response.url || shufersalProductUrl(code));
    if (!response.ok || page.origin !== SHUFERSAL_ORIGIN || !page.pathname.includes('/p/')) {
      // Never await: inside Next.js route handlers a tee'd body's cancel() can wait forever.
      void response.body?.cancel().catch(() => {});
      if (response.status !== 404 && !response.ok) throw new Error(`Shufersal answered HTTP ${response.status}.`);
      continue;
    }
    const html = await response.text();
    const { name, imageUrl } = parseShufersalProductPage(html);
    const limit = shufersalPurchaseLimit(html);
    const offer = { ...parseShufersalOffer(html), checkedAt: new Date().toISOString(), ...(limit !== undefined && { purchaseLimit: limit }) };
    return { name, imageUrl, url: page.href, online: true, offer, expiresAt: Date.now() + FOUND_TTL_MS };
  }
  return { name: null, imageUrl: null, url: shufersalSearchUrl(record.name), online: false, expiresAt: Date.now() + MISSING_TTL_MS };
}

async function fetchRamiLevy(records: CatalogRecord[], signal?: AbortSignal): Promise<Map<string, Cached>> {
  const barcodes = [...new Set(records.map(record => record.productCode.replace(/^0+/u, '')).filter(code => /^\d{1,18}$/u.test(code)))];
  const found = new Map<string, { name: string; image: string | null; offer: NonNullable<SupplierProduct['offer']> }>();
  const store = getCheckoutConfig().ramiLevyDefaultStoreId;
  if (barcodes.length) {
    const response = await fetch(`${RAMI_LEVY}/api/catalog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Locale: 'he', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ store, items: barcodes.join(','), itemsBy: 'barcode', size: barcodes.length + 20 }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: 'no-store'
    });
    if (!response.ok) throw new Error(`Rami Levy answered HTTP ${response.status}.`);
    const data = await response.json() as { data?: Array<{ barcode: number | string; name?: string; images?: { small?: string }; price?: { price?: unknown }; available_in?: unknown; sale?: unknown }> };
    for (const item of data.data ?? []) {
      const barcode = String(item.barcode).replace(/^0+/u, '');
      const small = item.images?.small;
      if (item.name) {
        const now = new Date();
        const bundles = parseRamiBundlePromotions(item.sale, now);
        found.set(barcode, { name: item.name.trim().slice(0, 160), image: small && /^\/product\/[\w./-]+$/u.test(small) ? `${RAMI_LEVY_IMAGES}${small}` : null,
          offer: { ...parseRamiLevyOffer(item, store), checkedAt: now.toISOString(), ...(Array.isArray(item.sale) ? { bundles } : {}) } });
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
          expiresAt: Date.now() + missingTtl
        });
  }
  return result;
}

async function fetchMissing(records: CatalogRecord[], signal?: AbortSignal): Promise<Map<string, Cached>> {
  const result = new Map<string, Cached>();
  const shufersal = records.filter(record => record.retailer === 'shufersal');
  const ramiLevy = records.filter(record => record.retailer !== 'shufersal');
  const jobs: Array<Promise<void>> = [];
  if (ramiLevy.length) {
    jobs.push(fetchRamiLevy(ramiLevy, signal).then(found => { for (const [key, value] of found) result.set(key, value); }));
  }
  let next = 0;
  const worker = async () => {
    while (next < shufersal.length && !signal?.aborted) {
      const record = shufersal[next++]!;
      try {
        result.set(keyOf(record), await fetchShufersal(record, signal));
      } catch (error) {
        if (!signal?.aborted) console.warn('[catalog] Shufersal product page failed', errorMessage(error).slice(0, 120));
      }
    }
  };
  jobs.push(...Array.from({ length: Math.min(SHUFERSAL_CONCURRENCY, shufersal.length) }, worker));
  const settled = await Promise.allSettled(jobs);
  for (const outcome of settled) if (outcome.status === 'rejected' && !signal?.aborted) console.warn('[catalog] Supplier lookup failed', errorMessage(outcome.reason).slice(0, 120));
  return result;
}

const publicView = ({ name, imageUrl, imageFromSupplier, url, online, offer }: SupplierProduct): SupplierProduct => ({
  name, imageUrl, url, online, ...(imageFromSupplier !== undefined ? { imageFromSupplier } : {}), ...(offer ? { offer } : {})
});

/** Supplier details or a barcode-matched photo by catalog id. Unknown ids are left out. */
export async function supplierProducts(db: Db, ids: string[], options?: { signal?: AbortSignal; fresh?: boolean }): Promise<Record<string, SupplierProduct>> {
  const records = [...(await findProductsByIds(db, ids)).values()].filter(record => {
    if (record.retailer === 'shufersal' || record.retailer === 'rami_levy') return true;
    return !options?.fresh && (record.retailer === 'carrefour' || record.retailer === 'keshet_teamim') && canMatchPhotoAcrossStores(record);
  });
  if (options?.fresh) {
    const offers = await fetchMissing(records.slice(0, MAX_FETCHES_PER_CALL), options.signal);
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
  const toFetch = [...wanted.entries()].filter(([key]) => !inflight.has(key)).slice(0, MAX_FETCHES_PER_CALL);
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
      await collections.supplierProducts(db).bulkWrite([...found].map(([key, value]) => {
        const record = wanted.get(key)!;
        const document: SupplierProductDocument = {
          _id: key, retailer: record.retailer, productCode: record.productCode, ...publicView(value),
          fetchedAt: new Date(), expiresAt: new Date(value.expiresAt)
        };
        return { replaceOne: { filter: { _id: key }, replacement: document, upsert: true } };
      }), { ordered: false }).catch(error => console.warn('[catalog] Could not cache supplier products', errorMessage(error).slice(0, 120)));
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
      const value = await pending.catch(() => null);
      if (value) byKey.set(key, value);
    }
  }

  const result: Record<string, SupplierProduct> = {};
  for (const record of records) {
    const value = byKey.get(keyOf(record));
    if (value) result[record._id] = publicView(value);
  }
  return result;
}
