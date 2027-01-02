import type { Db } from 'mongodb';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import { productIdentityConflict } from '@engine/smartcart-requirement-evidence.mjs';
import { catalogNameWords, searchWords, tokenize, wordMatches } from '@engine/smartcart-search.mjs';
import type { MatchResults } from '@engine/smartcart-matcher.mjs';
import { storeKeyOf } from '@/lib/catalog/normalize';
import { catalogCodesForSupplierCode, supplierSearchHits, type StoreSearchHit } from '@/lib/catalog/supplier-search';
import { rankCatalogResults } from '@/lib/catalog/search-order';
import { findProductsByCodes } from '@/lib/db/products.repository';
import { approvedCatalogMatches } from '@/lib/shopping/substitutions';

// Price lists shorten product names: Shufersal's website sells "נייר טואלט פיור קלין" (brand לילי),
// and its price list calls the same barcode "נייר טואלט לילי פיור30גל". The matcher sees only the
// price-list name, so it can reject the exact product the customer named. The store's own website
// settles it: a product whose website name is the requested name is that product.

const SIZE_WORDS = new Set([
  'גליל', 'גלילים', 'גל', 'יח', 'יחידה', 'יחידות', 'מארז', 'אריזה', 'אריזת', 'חבילה', 'חבילת', 'בקבוק', 'פחית',
  'ג', 'גר', 'גרם', 'ק', 'קג', 'קילו', 'מ', 'מל', 'ל', 'ליטר', 'מטר', 'g', 'gr', 'kg', 'ml', 'l'
]);
const isNumber = (word: string) => /^\p{N}+$/u.test(word);

/**
 * True when the website's name is the requested name, word for word and in order. The brand and
 * the pack size may be left out of either one; a number the customer stated must be on the label.
 * One-word requests ("חלב") name a kind of product, not one product, so they never qualify.
 */
export function isNamedOnline(request: string, hit: StoreSearchHit): boolean {
  if (!hit.name) return false;
  const brand = new Set(searchWords(hit.brand ?? ''));
  const nameWords = (text: string) => searchWords(text).filter(word => !isNumber(word) && !SIZE_WORDS.has(word) && !brand.has(word));
  const wanted = nameWords(request);
  if (wanted.length < 2 || wanted.join(' ') !== nameWords(hit.name).join(' ')) return false;
  const onLabel = new Set(tokenize(`${hit.name} ${hit.size ?? ''}`));
  return tokenize(request).filter(isNumber).every(number => onLabel.has(number));
}

/** The store's catalog products that its website sells under the requested name. */
async function productsNamedOnline(db: Db, storeKey: string, item: EngineItem): Promise<CatalogRecord[]> {
  // The websites are in Hebrew, so a request in another language is compared by the customer's own words.
  const names = [...new Set([item.product, item.sourceText ?? ''])].filter(name => /[א-ת]/u.test(name));
  if (!names.length) return [];
  const retailer = storeKey.split(':')[0]!;
  const hits = (await supplierSearchHits(db, retailer, names[0]!)).filter(hit => names.some(name => isNamedOnline(name, hit)));
  if (!hits.length) return [];
  const records = await findProductsByCodes(db, hits.flatMap(hit => catalogCodesForSupplierCode(retailer, hit.code)), storeKey);
  return hits.flatMap(hit => {
    const codes = catalogCodesForSupplierCode(retailer, hit.code);
    const words = searchWords(`${hit.name} ${hit.brand ?? ''}`).filter(word => !isNumber(word) && !SIZE_WORDS.has(word));
    const sold = records.filter(record => codes.includes(record.productCode) &&
      catalogNameWords(record.name).some(nameWord => words.some(word => wordMatches(nameWord, word))));
    // A short code can also be another product's full code. Two answers identify nothing.
    return sold.length === 1 ? sold : [];
  });
}

/**
 * Add the products that a store's website sells under the requested name, for stores where the
 * matcher accepted nothing. It overrules a saved rejection. The catalog must still prove every
 * mandatory requirement, and products the customer reported unavailable stay out.
 */
export async function withStoreNameMatches(db: Db, item: EngineItem, results: MatchResults, storeKeys: readonly string[],
  excludedIds: readonly string[] = []): Promise<{ results: MatchResults; added: CatalogRecord[] }> {
  const matched = new Set(results.matches.map(row => storeKeyOf(row.product)));
  const found = (await Promise.all(storeKeys.filter(key => !matched.has(key)).map(key => productsNamedOnline(db, key, item)))).flat()
    .filter(record => !excludedIds.includes(record._id) && !productIdentityConflict(item, record));
  const approved = approvedCatalogMatches(item, [...new Map(found.map(record => [record._id, record])).values()]).matches
    .map(row => ({ ...row, reason: 'The store\'s website sells this product under the requested name.' }));
  if (!approved.length) return { results, added: [] };
  const ids = new Set(approved.map(row => row.product._id));
  const others = { rejected: results.rejected.filter(row => !ids.has(row.product._id)), uncertain: results.uncertain.filter(row => !ids.has(row.product._id)) };
  const checked = results.rejected.length + results.uncertain.length - others.rejected.length - others.uncertain.length;
  return {
    results: { ...results, ...others, matches: [...results.matches, ...approved], totalCandidates: results.totalCandidates + approved.length - checked },
    added: approved.map(row => row.product)
  };
}

/** Names of the products closest to a request that nothing matched, to ask "did you mean ...?". */
export function closestProductNames(item: EngineItem, results: MatchResults, limit = 3): string[] {
  const words = [...new Set(searchWords(item.product))];
  const shared = (name: string) => {
    const tokens = catalogNameWords(name);
    return words.filter(word => tokens.some(token => wordMatches(token, word))).length;
  };
  const candidates = [...results.uncertain, ...results.rejected].map(row => ({ product: row.product, shared: shared(row.product.name) }));
  const best = Math.max(0, ...candidates.map(candidate => candidate.shared));
  // Only near names: sharing "נייר טואלט" alone does not make every toilet paper a suggestion.
  if (best * 2 <= words.length) return [];
  const near = candidates.filter(candidate => candidate.shared === best).map(candidate => candidate.product);
  return [...new Set(rankCatalogResults(near, [item.product]).map(product => product.name))].slice(0, limit);
}
