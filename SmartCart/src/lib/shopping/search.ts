import type { Db } from 'mongodb';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import { findProductByCode, findProducts, findProductsByBarcodes, inTurns } from '@/lib/db/products.repository';
import { sharedBarcode } from '@/lib/catalog/barcodes';
import { retailerLabel, storeKeyOf } from '@/lib/catalog/normalize';
import { rankCatalogResults } from '@/lib/catalog/search-order';
import { constraintProof, manufacturerName, productIdentityConflict } from '@engine/smartcart-requirement-evidence.mjs';
import { phraseWords } from '@engine/smartcart-search.mjs';
import { catalogCodesForSupplierCode, SEARCHABLE_WEBSITES, siteGroup, supplierRanking, supplierSearchCodes } from '@/lib/catalog/supplier-search';
import { matchProductFingerprint } from '@/lib/shopping/matching';

/**
 * The products of one store that Gemini checks for one item. In 500 past store searches, the
 * cheapest right product was among the first 50 in 99 of 100.
 */
export const CANDIDATES_PER_STORE = 50;
/** When no product proves what the customer insists on, this many are checked only to name the closest ones. */
const UNPROVEN_CANDIDATES = 24;
/** Checked per store in the second search, for a store without a fitting product. */
const WIDER_CANDIDATES_PER_STORE = 30;
/** The first products a store's website shows for a search. The later ones have little to do with it. */
const WEBSITE_RESULTS = 20;

export interface SearchOutcome {
  terms: string[];
  /** The products worth checking, the most likely first. */
  candidates: CatalogRecord[];
  totalMatched: number;
  /** A store has more products like this than are checked. */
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

/** The other words of a request, which bring the products that fit it best to the front. */
const requestDetails = (item: EngineItem) => [...item.requirements, ...item.preferences];

/** Whether a product's size, name or maker proves a requirement or preference. */
function proves(item: EngineItem, record: CatalogRecord, value: string, type: 'REQUIREMENT' | 'PREFERENCE'): boolean {
  const declared = item.constraintEvidence?.find(entry => entry.type === type && entry.value === value)?.kind;
  return (declared ? [declared] : ['OTHER', 'BRAND'] as const).some(kind => constraintProof(value, record, item, kind).result === 'MET');
}

/**
 * The products that Gemini should check. Without proof of every requirement no product is accepted,
 * whatever Gemini answers, so those are left out. Each store has its own limit, and a product equal to
 * one checked for another store comes with it, because equal products share one check.
 */
function worthChecking(item: EngineItem, found: CatalogRecord[], perStore: number): { candidates: CatalogRecord[]; truncated: boolean; proven: boolean } {
  const possible = found.filter(record => !productIdentityConflict(item, record));
  const proven = item.requirements.length
    ? possible.filter(record => item.requirements.every(value => proves(item, record, value, 'REQUIREMENT'))) : possible;
  if (!proven.length) return { candidates: possible.slice(0, UNPROVEN_CANDIDATES), truncated: possible.length > UNPROVEN_CANDIDATES, proven: false };
  const preferred = item.preferences.length
    ? new Map(proven.map(record => [record, item.preferences.filter(value => proves(item, record, value, 'PREFERENCE')).length])) : null;
  const ranked = preferred ? [...proven].sort((a, b) => preferred.get(b)! - preferred.get(a)!) : proven;
  const counts = new Map<string, number>();
  const chosen = new Set<string>();
  for (const record of ranked) {
    const store = storeKeyOf(record);
    const count = (counts.get(store) ?? 0) + 1;
    counts.set(store, count);
    if (count <= perStore) chosen.add(matchProductFingerprint(record));
  }
  return {
    candidates: ranked.filter(record => chosen.has(matchProductFingerprint(record))),
    truncated: [...counts.values()].some(count => count > perStore), proven: true
  };
}

/** Candidate retrieval for one requested item, read from MongoDB. */
export async function searchItemCandidates(db: Db, item: EngineItem, options: { storeKeys?: readonly string[] } = {}): Promise<SearchOutcome> {
  const started = Date.now();
  const byCode = item.catalogProductCode
    ? (await findProductByCode(db, item.catalogProductCode)).filter(record => !options.storeKeys?.length || options.storeKeys.includes(storeKeyOf(record)))
    : null;
  const found = byCode
    ? { products: byCode, totalMatched: byCode.length }
    : await findProducts(db, { terms: item.searchTerms, details: [item.product, ...requestDetails(item)], storeKeys: options.storeKeys });
  const { candidates, truncated } = byCode
    ? { candidates: byCode, truncated: false } : worthChecking(item, found.products, CANDIDATES_PER_STORE);
  const perStore: Record<string, number> = {};
  for (const record of candidates) {
    const label = `${retailerLabel(record.retailer)} ${record.storeId}`;
    perStore[label] = (perStore[label] ?? 0) + 1;
  }
  return { terms: item.searchTerms, candidates, totalMatched: found.totalMatched, truncated, perStore, durationMs: Date.now() - started };
}

const isHebrewWord = (word: string) => /^[א-ת]{3,}$/u.test(word);

/**
 * A second, wider search for stores where nothing fitted: products with any one word of the request, and
 * products that the websites of Shufersal and Rami Levy find for it, by their barcodes. Products already
 * checked are left out.
 */
export async function searchWider(db: Db, item: EngineItem, storeKeys: readonly string[], checked: readonly CatalogRecord[]): Promise<CatalogRecord[]> {
  const words = [...new Set([...item.searchTerms, item.product].flatMap(phraseWords))].filter(isHebrewWord).slice(0, 12);
  const query = [item.product, ...item.searchTerms].find(text => /[א-ת]/u.test(text)) ?? '';
  const [byWord, own, codes] = await Promise.all([
    words.length ? findProducts(db, { terms: words, storeKeys }).then(found => found.products) : [],
    Promise.all(storeKeys.map(async storeKey => (await supplierRanking(db, storeKey, query)).records.slice(0, WEBSITE_RESULTS))),
    Promise.all(SEARCHABLE_WEBSITES.map(async retailer => (await supplierSearchCodes(db, retailer, query)).slice(0, WEBSITE_RESULTS)
      .flatMap(code => catalogCodesForSupplierCode(retailer, code))))
  ]);
  const barcodes = codes.flat().map(sharedBarcode).filter(code => code !== null);
  const online = [...own.flat(), ...await findProductsByBarcodes(db, barcodes, storeKeys)];
  const seen = new Set(checked.map(matchProductFingerprint));
  // What the websites show for the whole request comes before products that only share a word with it.
  const found = new Map([...online, ...rankCatalogResults(byWord, item.searchTerms, [item.product, ...requestDetails(item)])].map(record => [record._id, record]));
  const { candidates, proven } = worthChecking(item, [...found.values()].filter(record => !seen.has(matchProductFingerprint(record))), WIDER_CANDIDATES_PER_STORE);
  return proven ? candidates : [];
}

/**
 * Bounded catalog exploration for questions such as availability and for picking a product. The
 * catalog finds every product with the words; each store's own website search decides which come
 * first (it ranks by what shoppers buy, so "קמח" shows plain white flour, not almond flour). Stores
 * take turns so every store's best matches are shown.
 */
export async function exploreProducts(db: Db, terms: string[], options: { storeKeys?: readonly string[]; limit?: number } = {}): Promise<{ totalMatched: number; results: CompactProduct[] }> {
  const limit = Math.min(options.limit ?? 15, 30);
  const found = await findProducts(db, { terms, storeKeys: options.storeKeys });
  const storeKeys = options.storeKeys?.length ? options.storeKeys : [...new Set(found.products.map(storeKeyOf))];
  const query = terms.find(term => phraseWords(term).length) ?? '';
  const rankings = await Promise.all(storeKeys.slice(0, 4).map(storeKey => supplierRanking(db, storeKey, query)));
  const sitePosition = new Map<string, number>();
  for (const ranking of rankings) for (const [id, position] of ranking.rank) sitePosition.set(id, position);
  const byId = new Map([...found.products, ...rankings.flatMap(ranking => ranking.records)].map(record => [record._id, record]));
  const place = new Map([...byId.keys()].map((id, index) => [id, index]));
  const group = (id: string) => siteGroup(sitePosition.get(id));
  const ordered = [...byId.values()].sort((a, b) =>
    (group(a._id) === group(b._id) ? 0 : group(a._id) < group(b._id) ? -1 : 1) || place.get(a._id)! - place.get(b._id)!);
  return { totalMatched: Math.max(found.totalMatched, byId.size), results: inTurns(ordered, limit).map(compactProduct) };
}
