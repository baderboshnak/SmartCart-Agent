import type { Db, Filter } from 'mongodb';
import { catalogNameWords, gereshForms, hebrewWordForms, otherNames, searchWords } from '@engine/smartcart-search.mjs';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { collections } from '@/lib/db/mongodb';
import { CATALOG_RECORD_PROJECTION, type ProductDocument } from '@/lib/catalog/normalize';
import { ValidationError } from '@/lib/shared/errors';
import { activeStoreKeys, isActiveStore } from '@/lib/catalog/production-stores';

export const MAX_SEARCH_LIMIT = 2000;
const MAX_PHRASES = 12;
const MAX_WORDS_PER_PHRASE = 6;

const listedProduct = { 'catalog.inactive': null };

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** The words of each search phrase, read as the in-memory search engine reads them. */
export function searchPhrases(terms: string[]): string[][] {
  return terms
    .filter(term => typeof term === 'string')
    .map(term => searchWords(term))
    .filter(words => words.length > 0);
}

const prefixClause = (prefix: string) => ({ searchTokens: { $regex: `^${escapeRegex(prefix)}` } });

/** The word written with an apostrophe in the name ("צ'יפס"), whose stored words split there. */
function gereshClause(word: string): Filter<ProductDocument>[] {
  const forms = gereshForms(word);
  if (!forms) return [];
  const long = word.length >= 4;
  // A one-letter start ("ביצה" -> "ה") would read thousands of index entries.
  const endings = forms.endings.map(ending => long && ending.length >= 3 ? prefixClause(ending) : { searchTokens: ending });
  return [{ $and: [
    endings.length === 1 ? endings[0]! : { $or: endings },
    { name: { $regex: `(^|[^\\p{L}])${forms.name}${long ? '' : '($|[^\\p{L}])'}` } }
  ] }];
}

/** One search word: the word itself, plus its other Hebrew singular and plural forms and spellings. */
function wordClause(word: string): Filter<ProductDocument> {
  const { prefixes, exact } = hebrewWordForms(word);
  const options: Filter<ProductDocument>[] = [
    word.length >= 4 ? prefixClause(word) : { searchTokens: word },
    ...prefixes.map(prefixClause),
    ...(exact.length ? [{ searchTokens: { $in: exact } }] : []),
    ...gereshClause(word)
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
  products: CatalogRecord[];
  totalMatched: number;
  truncated: boolean;
}

function rankingWords(terms: string[]) {
  const phrases = searchPhrases(terms);
  return { words: [...new Set(phrases.flat())], heads: [...new Set(phrases.map(phrase => phrase[0]!))] };
}

/** Order a truncated search by title relevance, then by price. */
export function rankCatalogResults(records: CatalogRecord[], terms: string[]): CatalogRecord[] {
  const { words, heads } = rankingWords(terms);
  return records.map(record => {
    const tokens = catalogNameWords(record.name);
    return { record, matched: words.filter(word => tokens.includes(word)).length, startsWithHead: heads.includes(tokens[0]!) };
  }).sort((a, b) => b.matched - a.matched || Number(b.startsWithHead) - Number(a.startsWithHead) ||
    Math.round(a.record.pricing.listedPriceIls * 100) - Math.round(b.record.pricing.listedPriceIls * 100) ||
    (a.record._id < b.record._id ? -1 : a.record._id > b.record._id ? 1 : 0)).map(result => result.record);
}

/** Bounded, projected search. Results are original catalog records in a stable order. */
export async function findProducts(db: Db, options: { terms: string[]; rankTerms?: string[]; storeKeys?: string[]; limit: number; balanceByStore?: boolean }): Promise<ProductSearchResult> {
  const limit = Math.max(1, Math.min(options.limit, MAX_SEARCH_LIMIT));
  const storeKeys = options.storeKeys?.length ? options.storeKeys.filter(isActiveStore) : activeStoreKeys();
  if (storeKeys?.length === 0) return { products: [], totalMatched: 0, truncated: false };
  const filter = { ...buildSearchFilter(searchPhrases(options.terms), storeKeys && [...storeKeys]), ...listedProduct };
  const products = collections.products(db);
  const [totalMatched, firstRows] = await Promise.all([
    products.countDocuments(filter),
    products.find(filter, { projection: CATALOG_RECORD_PROJECTION }).sort({ _id: 1 }).limit(limit).toArray()
  ]);
  if (totalMatched <= firstRows.length) return { products: firstRows, totalMatched, truncated: false };

  const ranking = rankingWords([...options.terms, ...(options.rankTerms ?? [])]);
  const words = [...new Set(ranking.words.flatMap(word => [word, ...(gereshForms(word)?.endings ?? [])]))];
  const heads = [...new Set(ranking.heads.flatMap(word => [word, ...(gereshForms(word)?.endings ?? []).map(ending => word.slice(0, -ending.length))]))];
  const balanced = options.balanceByStore && storeKeys?.length !== 1;
  const tokens = { $ifNull: ['$searchTokens', []] };
  const rows = await products.aggregate<CatalogRecord>([
    { $match: filter },
    // $documentNumber accepts one sort field. A BSON object keeps the ordering of each criterion.
    { $set: { searchOrder: {
      matchingWords: { $multiply: [-1, { $size: { $setIntersection: [tokens, words] } }] },
      headPosition: { $cond: [{ $in: [{ $arrayElemAt: [tokens, 0] }, heads] }, 0, 1] },
      price: '$pricing.listedPriceCents',
      id: '$_id'
    } } },
    ...(balanced ? [{ $setWindowFields: { partitionBy: '$storeKey', sortBy: { searchOrder: 1 }, output: { storePosition: { $documentNumber: {} } } } }] : []),
    { $sort: balanced ? { storePosition: 1, searchOrder: 1 } : { searchOrder: 1 } },
    { $limit: limit },
    { $project: { ...CATALOG_RECORD_PROJECTION, searchOrder: 0, storePosition: 0 } }
  ]).toArray();
  return { products: rows, totalMatched, truncated: totalMatched > rows.length };
}

export async function findProductsByIds(db: Db, ids: string[]): Promise<Map<string, CatalogRecord>> {
  if (!ids.length) return new Map();
  const keys = activeStoreKeys();
  const rows = await collections.products(db)
    .find({ _id: { $in: [...new Set(ids)] }, ...(keys && { storeKey: { $in: keys } }), ...listedProduct }, { projection: CATALOG_RECORD_PROJECTION })
    .toArray();
  return new Map(rows.map(row => [row._id, row as unknown as CatalogRecord]));
}

/** Keyset pagination over one exact store. */
export async function findProductsByStore(db: Db, storeKey: string, options: { limit?: number; afterId?: string } = {}): Promise<CatalogRecord[]> {
  if (!isActiveStore(storeKey)) return [];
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
  const active = activeStoreKeys();
  const filter: Filter<ProductDocument> = storeKey ? { storeKey, productCode } :
    active ? { productCode, storeKey: { $in: active } } : { productCode };
  const rows = await collections.products(db).find({ ...filter, ...listedProduct }, { projection: CATALOG_RECORD_PROJECTION }).limit(50).toArray();
  return rows as unknown as CatalogRecord[];
}

/** One store's listed products with these codes. */
export async function findProductsByCodes(db: Db, productCodes: string[], storeKey: string): Promise<CatalogRecord[]> {
  if (!productCodes.length || !isActiveStore(storeKey)) return [];
  const rows = await collections.products(db)
    .find({ storeKey, productCode: { $in: [...new Set(productCodes)] }, ...listedProduct }, { projection: CATALOG_RECORD_PROJECTION })
    .toArray();
  return rows as unknown as CatalogRecord[];
}

export async function countProducts(db: Db, filter: Filter<ProductDocument> = {}): Promise<number> {
  return collections.products(db).countDocuments(filter);
}
