import type { Db } from 'mongodb';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import { findProductByCode, findProducts, rankCatalogResults } from '@/lib/db/products.repository';
import { retailerLabel, storeKeyOf } from '@/lib/catalog/normalize';
import { manufacturerName } from '@engine/smartcart-requirement-evidence.mjs';
import { catalogNameWords, searchWords } from '@engine/smartcart-search.mjs';
import { siteGroup, supplierRanking } from '@/lib/catalog/supplier-search';
import { activeStoreKeys } from '@/lib/catalog/production-stores';

/** Candidates per requested item sent to matching. Larger result sets are reported as truncated. */
export const ITEM_CANDIDATE_LIMIT = 800;
/** The app checks the best of them, the same number in development as on the live site. Standalone tools check them all. */
export const MATCH_CANDIDATE_LIMIT = 160;

export interface SearchOutcome {
  terms: string[];
  candidates: CatalogRecord[];
  totalMatched: number;
  truncated: boolean;
  perStore: Record<string, number>;
  durationMs: number;
}

export interface CompactProduct {
  id: string;
  name: string;
  manufacturer: string | null;
  package: string;
  weighted: boolean;
  priceIls: number;
  store: string;
  storeKey: string;
}

export function compactProduct(record: CatalogRecord): CompactProduct {
  const unit = record.package?.unit ?? '?';
  return {
    id: record._id,
    name: record.name,
    manufacturer: manufacturerName(record) || null,
    package: `${record.package?.quantity ?? '?'} ${unit}`,
    weighted: record.package?.isWeighted === true,
    priceIls: record.pricing.listedPriceIls,
    store: `${retailerLabel(record.retailer)} ${record.storeId}`,
    storeKey: storeKeyOf(record)
  };
}

/** Full-recall candidate retrieval for one requested item, read from MongoDB. */
export async function searchItemCandidates(db: Db, item: EngineItem, options: { storeKeys?: string[]; limit?: number } = {}): Promise<SearchOutcome> {
  const started = Date.now();
  const byCode = item.catalogProductCode
    ? (await findProductByCode(db, item.catalogProductCode)).filter(record => !options.storeKeys?.length || options.storeKeys.includes(storeKeyOf(record)))
    : null;
  const rankTerms = item.requirements.filter(requirement => /\d\s*[%٪]/u.test(requirement));
  const found = byCode
    ? { products: byCode, totalMatched: byCode.length, truncated: false }
    : await findProducts(db, { terms: item.searchTerms, rankTerms, storeKeys: options.storeKeys, limit: options.limit ?? ITEM_CANDIDATE_LIMIT, balanceByStore: true });
  let candidates = found.products;
  if (!byCode && activeStoreKeys() && candidates.length > MATCH_CANDIDATE_LIMIT) {
    const ranked = rankCatalogResults(candidates, [...item.searchTerms, ...rankTerms]);
    const buckets = new Map<string, CatalogRecord[]>();
    for (const record of ranked) {
      const key = storeKeyOf(record);
      const bucket = buckets.get(key) ?? [];
      bucket.push(record);
      buckets.set(key, bucket);
    }
    candidates = [];
    const lists = [...buckets.values()];
    for (let index = 0; candidates.length < MATCH_CANDIDATE_LIMIT; index++) {
      for (const list of lists) {
        const record = list[index];
        if (record && candidates.length < MATCH_CANDIDATE_LIMIT) candidates.push(record);
      }
    }
  }
  const perStore: Record<string, number> = {};
  for (const record of candidates) {
    const label = `${retailerLabel(record.retailer)} ${record.storeId}`;
    perStore[label] = (perStore[label] ?? 0) + 1;
  }
  return {
    terms: item.searchTerms,
    candidates,
    totalMatched: found.totalMatched,
    truncated: found.truncated || candidates.length < found.products.length,
    perStore,
    durationMs: Date.now() - started
  };
}

/** How well a product name fits the searched words: the product type leads Hebrew names. */
export function nameRelevance(name: string, words: readonly string[]): number {
  const tokens = catalogNameWords(name);
  const wanted = new Set(words);
  const position = tokens.slice(0, 3).findIndex(token => token === words[0]);
  return (position === -1 ? 0 : (3 - position) * 2) + Math.min(4, tokens.filter(token => wanted.has(token)).length);
}

const EXPLORE_POOL = 400;

/**
 * Bounded catalog exploration for questions such as availability and for picking a product. The
 * catalog finds every product with the words; each store's own website search decides which come
 * first (it ranks by what shoppers buy, so "קמח" shows plain white flour, not almond flour). Stores
 * take turns so every store's best matches are shown.
 */
export async function exploreProducts(db: Db, terms: string[], options: { storeKeys?: string[]; limit?: number } = {}): Promise<{ totalMatched: number; results: CompactProduct[] }> {
  const limit = Math.min(options.limit ?? 15, 30);
  const found = await findProducts(db, { terms, storeKeys: options.storeKeys, limit: EXPLORE_POOL, balanceByStore: true });
  const storeKeys = options.storeKeys?.length ? options.storeKeys : [...new Set(found.products.map(storeKeyOf))];
  const query = terms.find(term => searchWords(term).length) ?? '';
  const rankings = await Promise.all(storeKeys.slice(0, 4).map(storeKey => supplierRanking(db, storeKey, query)));
  const sitePosition = new Map<string, number>();
  for (const ranking of rankings) for (const [id, position] of ranking.rank) sitePosition.set(id, position);
  const words = searchWords(query);
  const byId = new Map([...found.products, ...rankings.flatMap(ranking => ranking.records)].map(record => [record._id, record]));
  const group = (id: string) => siteGroup(sitePosition.get(id));
  const ordered = [...byId.values()].sort((a, b) =>
    (group(a._id) === group(b._id) ? 0 : group(a._id) < group(b._id) ? -1 : 1) ||
    nameRelevance(b.name, words) - nameRelevance(a.name, words) ||
    a.pricing.listedPriceIls - b.pricing.listedPriceIls);
  const perStore = new Map<string, CatalogRecord[]>();
  for (const record of ordered) {
    const key = storeKeyOf(record);
    perStore.set(key, [...(perStore.get(key) ?? []), record]);
  }
  const results: CatalogRecord[] = [];
  for (let index = 0; results.length < limit && [...perStore.values()].some(list => index < list.length); index++) {
    for (const list of perStore.values()) if (list[index] && results.length < limit) results.push(list[index]!);
  }
  return { totalMatched: Math.max(found.totalMatched, byId.size), results: results.map(compactProduct) };
}
