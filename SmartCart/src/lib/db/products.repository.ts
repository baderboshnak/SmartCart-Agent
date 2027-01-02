import type { Db, Filter } from 'mongodb';
import { hebrewWordForms, otherNames, phraseWords } from '@engine/smartcart-search.mjs';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { collections } from '@/lib/db/mongodb';
import { storeKeyOf, type ProductDocument } from '@/lib/catalog/normalize';
import { rankCatalogResults } from '@/lib/catalog/search-order';
import { SHOPPING_PROJECTION, shoppingRecord, type StoredProduct } from '@/lib/catalog/shopping-record';
import { ValidationError } from '@/lib/shared/errors';
import { activeStoreKeys, isActiveStore } from '@/lib/catalog/production-stores';

/** The most products one search reads. */
export const MAX_SEARCH_LIMIT = 5000;
const MAX_PHRASES = 12;
const MAX_WORDS_PER_PHRASE = 6;

/** Sold by the store now, at a price that can be true. */
const listedProduct = { 'catalog.inactive': null, 'catalog.held': null };

/** Products as shopping sees them: today's price, and the name and size that all lists agree on. */
const records = (rows: unknown[]): CatalogRecord[] => {
  const now = new Date();
  return rows.map(row => shoppingRecord(row as StoredProduct, now));
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** The words of each search phrase, read as the in-memory search engine reads them. */
export function searchPhrases(terms: string[]): string[][] {
  return terms
    .filter(term => typeof term === 'string')
    .map(term => phraseWords(term))
    .filter(words => words.length > 0);
}

const prefixClause = (prefix: string) => ({ searchTokens: { $regex: `^${escapeRegex(prefix)}` } });

/** One search word: the word itself, plus its other Hebrew singular and plural forms and spellings. */
function wordClause(word: string): Filter<ProductDocument> {
  const { prefixes, exact } = hebrewWordForms(word);
  const options: Filter<ProductDocument>[] = [
    word.length >= 4 ? prefixClause(word) : { searchTokens: word },
    ...prefixes.map(prefixClause),
    ...(exact.length ? [{ searchTokens: { $in: exact } }] : [])
  ];
  return options.length === 1 ? options[0]! : { $or: options };
}

/**
 * Same semantics as engine/smartcart-search.mjs: every word of a phrase must equal a
 * name token, or prefix one when the word has at least 4 characters, or be another
 * singular or plural form of a Hebrew word. Phrases are ORed, as are the product's other names.
 */
export function buildSearchFilter(phrases: string[][], storeKeys?: string[]): Filter<ProductDocument> {
  if (!phrases.length) throw new ValidationError('No usable search terms were provided.');
  if (phrases.length > MAX_PHRASES || phrases.some(words => words.length > MAX_WORDS_PER_PHRASE)) {
    throw new ValidationError(`Use at most ${MAX_PHRASES} search phrases of up to ${MAX_WORDS_PER_PHRASE} words.`);
  }
  const clauses = phrases.flatMap(words => [words, ...otherNames(words)]).map(words => ({ $and: words.map(wordClause) }));
  const filter: Filter<ProductDocument> = clauses.length === 1 ? clauses[0]! : { $or: clauses };
  return storeKeys?.length ? { $and: [filter, { storeKey: { $in: storeKeys } }] } : filter;
}

export interface ProductSearchResult {
  /** The most likely products first. */
  products: CatalogRecord[];
  totalMatched: number;
  truncated: boolean;
}

/** The first product of each store, then the second of each, up to the limit. */
export function inTurns(ranked: CatalogRecord[], limit: number): CatalogRecord[] {
  const counts = new Map<string, number>();
  const place = new Map(ranked.map(record => {
    const store = storeKeyOf(record);
    counts.set(store, (counts.get(store) ?? 0) + 1);
    return [record, counts.get(store)!];
  }));
  return [...ranked].sort((a, b) => place.get(a)! - place.get(b)!).slice(0, limit);
}

/**
 * Every product with the words in these stores, the most likely ones first. Over the limit, each store
 * gives the same number. All of them are read at once: a wide word finds about 1,500 in four stores.
 */
export async function findProducts(db: Db, options: { terms: string[]; details?: string[]; storeKeys?: readonly string[]; limit?: number }): Promise<ProductSearchResult> {
  const limit = Math.max(1, Math.min(options.limit ?? MAX_SEARCH_LIMIT, MAX_SEARCH_LIMIT));
  const storeKeys = options.storeKeys?.length ? options.storeKeys.filter(isActiveStore) : activeStoreKeys();
  if (storeKeys?.length === 0) return { products: [], totalMatched: 0, truncated: false };
  const filter = { ...buildSearchFilter(searchPhrases(options.terms), storeKeys && [...storeKeys]), ...listedProduct };
  const products = collections.products(db);
  const rows = await products.find(filter, { projection: SHOPPING_PROJECTION, batchSize: MAX_SEARCH_LIMIT }).limit(MAX_SEARCH_LIMIT).toArray();
  const totalMatched = rows.length < MAX_SEARCH_LIMIT ? rows.length : await products.countDocuments(filter);
  const ranked = rankCatalogResults(records(rows), options.terms, options.details);
  return { products: ranked.length > limit ? inTurns(ranked, limit) : ranked, totalMatched, truncated: totalMatched > limit };
}

export async function findProductsByIds(db: Db, ids: string[]): Promise<Map<string, CatalogRecord>> {
  if (!ids.length) return new Map();
  const keys = activeStoreKeys();
  const rows = await collections.products(db)
    .find({ _id: { $in: [...new Set(ids)] }, ...(keys && { storeKey: { $in: keys } }), ...listedProduct }, { projection: SHOPPING_PROJECTION })
    .toArray();
  return new Map(records(rows).map(record => [record._id, record]));
}

/** Keyset pagination over one exact store. */
export async function findProductsByStore(db: Db, storeKey: string, options: { limit?: number; afterId?: string } = {}): Promise<CatalogRecord[]> {
  if (!isActiveStore(storeKey)) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const filter: Filter<ProductDocument> = { storeKey, ...(options.afterId ? { _id: { $gt: options.afterId } } : {}), ...listedProduct };
  const rows = await collections.products(db)
    .find(filter, { projection: SHOPPING_PROJECTION })
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();
  return records(rows);
}

export async function findProductByCode(db: Db, productCode: string, storeKey?: string): Promise<CatalogRecord[]> {
  if (storeKey && !isActiveStore(storeKey)) return [];
  const active = activeStoreKeys();
  const filter: Filter<ProductDocument> = storeKey ? { storeKey, productCode } :
    active ? { productCode, storeKey: { $in: active } } : { productCode };
  const rows = await collections.products(db).find({ ...filter, ...listedProduct }, { projection: SHOPPING_PROJECTION }).limit(50).toArray();
  return records(rows);
}

/** One store's listed products with these codes. */
export async function findProductsByCodes(db: Db, productCodes: string[], storeKey: string): Promise<CatalogRecord[]> {
  if (!productCodes.length || !isActiveStore(storeKey)) return [];
  const rows = await collections.products(db)
    .find({ storeKey, productCode: { $in: [...new Set(productCodes)] }, ...listedProduct }, { projection: SHOPPING_PROJECTION })
    .toArray();
  return records(rows);
}

/** The listed products of these stores with these barcodes. */
export async function findProductsByBarcodes(db: Db, barcodes: string[], storeKeys: readonly string[]): Promise<CatalogRecord[]> {
  const offered = storeKeys.filter(isActiveStore);
  if (!barcodes.length || !offered.length) return [];
  const rows = await collections.products(db)
    .find({ barcode: { $in: [...new Set(barcodes)] }, storeKey: { $in: offered }, ...listedProduct }, { projection: SHOPPING_PROJECTION })
    .toArray();
  return records(rows);
}

export async function countProducts(db: Db, filter: Filter<ProductDocument> = {}): Promise<number> {
  return collections.products(db).countDocuments(filter);
}
