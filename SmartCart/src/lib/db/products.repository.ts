import type { Db, Filter } from 'mongodb';
import { hebrewWordForms, tokenize } from '@engine/smartcart-search.mjs';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { collections } from '@/lib/db/mongodb';
import { CATALOG_RECORD_PROJECTION, type ProductDocument } from '@/lib/catalog/normalize';
import { ValidationError } from '@/lib/shared/errors';
import { isActiveStore, productionStoreKeys } from '@/lib/catalog/production-stores';

export const MAX_SEARCH_LIMIT = 2000;
const MAX_PHRASES = 12;
const MAX_WORDS_PER_PHRASE = 6;

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** Tokenize search phrases exactly as the original in-memory search engine does. */
export function searchPhrases(terms: string[]): string[][] {
  return terms
    .filter(term => typeof term === 'string')
    .map(term => tokenize(term))
    .filter(words => words.length > 0);
}

const prefixClause = (prefix: string) => ({ searchTokens: { $regex: `^${escapeRegex(prefix)}` } });

/** One search word: the word itself, plus its other Hebrew singular and plural forms. */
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
 * singular or plural form of a Hebrew word. Phrases are ORed.
 */
export function buildSearchFilter(phrases: string[][], storeKeys?: string[]): Filter<ProductDocument> {
  if (!phrases.length) throw new ValidationError('No usable search terms were provided.');
  if (phrases.length > MAX_PHRASES || phrases.some(words => words.length > MAX_WORDS_PER_PHRASE)) {
    throw new ValidationError(`Use at most ${MAX_PHRASES} search phrases of up to ${MAX_WORDS_PER_PHRASE} words.`);
  }
  const clauses = phrases.map(words => ({ $and: words.map(wordClause) }));
  const filter: Filter<ProductDocument> = clauses.length === 1 ? clauses[0]! : { $or: clauses };
  return storeKeys?.length ? { $and: [filter, { storeKey: { $in: storeKeys } }] } : filter;
}

export interface ProductSearchResult {
  products: CatalogRecord[];
  totalMatched: number;
  truncated: boolean;
}

/** Bounded, projected search. Results are original catalog records in a stable order. */
export async function findProducts(db: Db, options: { terms: string[]; storeKeys?: string[]; limit: number; balanceByStore?: boolean }): Promise<ProductSearchResult> {
  const limit = Math.max(1, Math.min(options.limit, MAX_SEARCH_LIMIT));
  const storeKeys = options.storeKeys?.length ? options.storeKeys.filter(isActiveStore) : productionStoreKeys();
  if (storeKeys?.length === 0) return { products: [], totalMatched: 0, truncated: false };
  const filter = buildSearchFilter(searchPhrases(options.terms), storeKeys && [...storeKeys]);
  const products = collections.products(db);
  const [totalMatched, firstRows] = await Promise.all([
    products.countDocuments(filter),
    products.find(filter, { projection: CATALOG_RECORD_PROJECTION }).sort({ _id: 1 }).limit(limit).toArray()
  ]);
  // Keep the candidate limit while giving each matching branch a chance to
  // contribute. A global _id sort otherwise fills the limit with early chains.
  const rows = options.balanceByStore && totalMatched > firstRows.length && storeKeys?.length !== 1
    ? await products.aggregate<ProductDocument>([
      { $match: filter },
      { $setWindowFields: { partitionBy: '$storeKey', sortBy: { _id: 1 }, output: { storePosition: { $documentNumber: {} } } } },
      { $sort: { storePosition: 1, _id: 1 } },
      { $limit: limit },
      { $project: { ...CATALOG_RECORD_PROJECTION, storePosition: 0 } }
    ]).toArray()
    : firstRows;
  return { products: rows as unknown as CatalogRecord[], totalMatched, truncated: totalMatched > rows.length };
}

export async function findProductsByIds(db: Db, ids: string[]): Promise<Map<string, CatalogRecord>> {
  if (!ids.length) return new Map();
  const rows = await collections.products(db)
    .find({ _id: { $in: [...new Set(ids)] } }, { projection: CATALOG_RECORD_PROJECTION })
    .toArray();
  return new Map(rows.map(row => [row._id, row as unknown as CatalogRecord]));
}

/** Keyset pagination over one exact store. */
export async function findProductsByStore(db: Db, storeKey: string, options: { limit?: number; afterId?: string } = {}): Promise<CatalogRecord[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  const filter: Filter<ProductDocument> = options.afterId
    ? { storeKey, _id: { $gt: options.afterId } }
    : { storeKey };
  const rows = await collections.products(db)
    .find(filter, { projection: CATALOG_RECORD_PROJECTION })
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();
  return rows as unknown as CatalogRecord[];
}

export async function findProductByCode(db: Db, productCode: string, storeKey?: string): Promise<CatalogRecord[]> {
  if (storeKey && !isActiveStore(storeKey)) return [];
  const active = productionStoreKeys();
  const filter: Filter<ProductDocument> = storeKey ? { storeKey, productCode } :
    active ? { productCode, storeKey: { $in: active } } : { productCode };
  const rows = await collections.products(db).find(filter, { projection: CATALOG_RECORD_PROJECTION }).limit(50).toArray();
  return rows as unknown as CatalogRecord[];
}

export async function countProducts(db: Db, filter: Filter<ProductDocument> = {}): Promise<number> {
  return collections.products(db).countDocuments(filter);
}
