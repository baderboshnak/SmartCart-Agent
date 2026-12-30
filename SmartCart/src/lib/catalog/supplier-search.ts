import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { websiteSearchWords } from '@engine/smartcart-search.mjs';
import { collections } from '@/lib/db/mongodb';
import { CATALOG_RECORD_PROJECTION, storeKeyOf } from '@/lib/catalog/normalize';
import { isActiveStore } from '@/lib/catalog/production-stores';
import { getCheckoutConfig } from '@/lib/env';
import { errorMessage } from '@/lib/shared/errors';

// What a shopper sees when they search the store's own website. The price lists carry every product
// but no notion of which flour is "the regular one"; the stores' searches rank by popularity, so
// "קמח" puts plain white flour first. SmartCart uses that order to rank its own catalog matches.
// Checked against the live sites on 2026-11-28:
// - Shufersal: GET /online/he/search/results?q=<text>&limit=<n> (Accept: application/json) returns
//   { results: [{ code: "P_3107216", name, ... }] }. Short codes are Shufersal's own; the price list
//   writes them as 729 + the code padded to 10 digits ("7290003107216").
// - Rami Levy: POST /api/catalog { q, store, aggs: 1, size } returns { data: [{ barcode, name }] }.
// Results are cached in MongoDB (supplier_searches, TTL index) and in memory.

/** One product in a store's own search results, as its website names it. */
export interface StoreSearchHit {
  code: string;
  name?: string;
  brand?: string;
  /** The pack size when the website shows it apart from the name ("30 גלילים"). */
  size?: string;
}

export interface SupplierSearchDocument {
  _id: string;
  retailer: string;
  query: string;
  /** The store's own product codes, in the order its website shows them. */
  codes: string[];
  /** The same products with their website names. Older documents have only codes. */
  hits?: StoreSearchHit[];
  fetchedAt: Date;
  expiresAt: Date;
}

const FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const EMPTY_TTL_MS = 60 * 60 * 1000;
const FAILED_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;
const RESULT_LIMIT = 60;
const MEMORY_LIMIT = 500;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

type Cached = { hits: StoreSearchHit[]; expiresAt: number };
const globalStore = globalThis as typeof globalThis & {
  __smartcartSupplierSearchHits?: Map<string, Cached>;
  __smartcartSupplierSearchHitsInflight?: Map<string, Promise<StoreSearchHit[]>>;
};
const memory = (globalStore.__smartcartSupplierSearchHits ??= new Map());
const inflight = (globalStore.__smartcartSupplierSearchHitsInflight ??= new Map());

/** Shufersal's short code as the price list writes it, plus the code itself. */
export function catalogCodesForSupplierCode(retailer: string, code: string): string[] {
  const clean = code.replace(/^P_/u, '').trim();
  if (!/^\d{1,18}$/u.test(clean)) return [];
  if (retailer !== 'shufersal' || clean.length >= 10) return [clean];
  return [clean, `729${clean.padStart(10, '0')}`];
}

export function normalizeSupplierQuery(query: string): string {
  return websiteSearchWords(query).slice(0, 6).join(' ').slice(0, 80);
}

const label = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 160) : undefined;

async function fetchShufersal(query: string): Promise<StoreSearchHit[]> {
  const url = `https://www.shufersal.co.il/online/he/search/results?q=${encodeURIComponent(query)}&limit=${RESULT_LIMIT}`;
  const response = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: 'no-store' });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Shufersal search answered HTTP ${response.status}.`);
  }
  const data = await response.json() as { results?: Array<{ code?: string; name?: unknown; brandName?: unknown; unitDescription?: unknown }> };
  return (data.results ?? []).map(item => ({
    code: String(item.code ?? ''), name: label(item.name), brand: label(item.brandName), size: label(item.unitDescription)
  })).filter(hit => hit.code);
}

async function fetchRamiLevy(query: string): Promise<StoreSearchHit[]> {
  const response = await fetch('https://www.rami-levy.co.il/api/catalog', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Locale: 'he', 'User-Agent': USER_AGENT },
    body: JSON.stringify({ q: query, store: getCheckoutConfig().ramiLevyDefaultStoreId, aggs: 1, from: 0, size: RESULT_LIMIT }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: 'no-store'
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Rami Levy search answered HTTP ${response.status}.`);
  }
  const data = await response.json() as { data?: Array<{ barcode?: number | string; name?: unknown; gs?: { BrandName?: unknown } | null }> };
  return (data.data ?? []).map(item => ({
    code: String(item.barcode ?? ''), name: label(item.name), brand: label(item.gs?.BrandName)
  })).filter(hit => hit.code);
}

type StoreSearch = (retailer: string, query: string) => Promise<Array<string | StoreSearchHit>>;
const liveSearch = (retailer: string, query: string) => retailer === 'shufersal' ? fetchShufersal(query) : fetchRamiLevy(query);
let storeSearch: StoreSearch = liveSearch;

/** Tests replace the websites with fixed results (or none); null restores the live sites and clears the caches. */
export function setStoreSearchForTests(search: StoreSearch | null): void {
  storeSearch = search ?? liveSearch;
  memory.clear();
  inflight.clear();
}

function remember(key: string, value: Cached): void {
  memory.delete(key);
  if (memory.size >= MEMORY_LIMIT) memory.delete(memory.keys().next().value!);
  memory.set(key, value);
}

/** The store's product codes for a search, in the store's own order. Empty when the site cannot be reached. */
export async function supplierSearchCodes(db: Db, retailer: string, rawQuery: string): Promise<string[]> {
  return (await supplierSearchHits(db, retailer, rawQuery)).map(hit => hit.code);
}

/** The store's search results with their website names, in the store's own order. */
export async function supplierSearchHits(db: Db, retailer: string, rawQuery: string): Promise<StoreSearchHit[]> {
  if (retailer !== 'shufersal' && retailer !== 'rami_levy') return [];
  const query = normalizeSupplierQuery(rawQuery);
  if (!query) return [];
  const key = `${retailer}:${query}`;
  const cached = memory.get(key);
  const testing = storeSearch !== liveSearch;
  if (cached && cached.expiresAt > Date.now() && !testing) return cached.hits;
  const running = inflight.get(key);
  if (running) return running;

  const job = (async () => {
    const stored = testing ? null : await collections.supplierSearches(db).findOne({ _id: key, hits: { $exists: true }, expiresAt: { $gt: new Date() } }).catch(() => null);
    if (stored?.hits) {
      remember(key, { hits: stored.hits, expiresAt: stored.expiresAt.getTime() });
      return stored.hits;
    }
    try {
      const hits = (await storeSearch(retailer, query)).map(hit => typeof hit === 'string' ? { code: hit } : hit);
      if (testing) return hits;
      const expiresAt = new Date(Date.now() + (hits.length ? FOUND_TTL_MS : EMPTY_TTL_MS));
      remember(key, { hits, expiresAt: expiresAt.getTime() });
      const document: SupplierSearchDocument = { _id: key, retailer, query, codes: hits.map(hit => hit.code), hits, fetchedAt: new Date(), expiresAt };
      await collections.supplierSearches(db).replaceOne({ _id: key }, document, { upsert: true })
        .catch(error => console.warn('[catalog] Could not cache a store search', errorMessage(error).slice(0, 120)));
      return hits;
    } catch (error) {
      console.warn('[catalog] Store search failed', retailer, errorMessage(error).slice(0, 120));
      remember(key, { hits: [], expiresAt: Date.now() + FAILED_TTL_MS });
      return [];
    }
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/**
 * Store search positions in groups: the first results of a store's search are what shoppers mean,
 * but their exact order also carries promotions (Shufersal lists sponsored gluten-free flour above
 * plain flour). Within a group, callers sort by fit and price. Unranked products sort last.
 */
export const SITE_GROUP_SIZE = 8;
export function siteGroup(position: number | undefined): number {
  return position === undefined ? Number.POSITIVE_INFINITY : Math.floor(position / SITE_GROUP_SIZE);
}

export interface SupplierRanking {
  /** Catalog products the store's search shows, in its order. */
  records: CatalogRecord[];
  /** Position on the store's search (0 = first) by catalog product id. */
  rank: Map<string, number>;
}

/** Catalog products of one store ranked as the store's own website ranks them for a search. */
export async function supplierRanking(db: Db, storeKey: string, query: string): Promise<SupplierRanking> {
  if (!isActiveStore(storeKey)) return { records: [], rank: new Map() };
  const retailer = storeKey.split(':')[0] ?? '';
  const codes = await supplierSearchCodes(db, retailer, query);
  if (!codes.length) return { records: [], rank: new Map() };
  const positionByCode = new Map<string, number>();
  codes.forEach((code, position) => {
    for (const candidate of catalogCodesForSupplierCode(retailer, code)) {
      if (!positionByCode.has(candidate)) positionByCode.set(candidate, position);
    }
  });
  const rows = await collections.products(db)
    .find({ storeKey, productCode: { $in: [...positionByCode.keys()] } }, { projection: CATALOG_RECORD_PROJECTION })
    .toArray() as unknown as CatalogRecord[];
  const rank = new Map<string, number>();
  for (const record of rows) {
    if (storeKeyOf(record) !== storeKey) continue;
    rank.set(record._id, positionByCode.get(String(record.productCode))!);
  }
  const records = rows.filter(record => rank.has(record._id)).sort((a, b) => rank.get(a._id)! - rank.get(b._id)!);
  return { records, rank };
}
