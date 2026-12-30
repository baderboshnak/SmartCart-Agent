import type { CatalogRecord } from './engine-types.mjs';

export function tokenize(value: unknown): string[];
/** Words of a search phrase; a word with an apostrophe ("צ'יפס") is one word without it. */
export function searchWords(term: unknown): string[];
/** Words of a product name, with its apostrophe words written whole first. */
export function catalogNameWords(name: unknown): string[];
/** Words for a store's own website search, which keep their apostrophe. */
export function websiteSearchWords(term: unknown): string[];
/** How a word that may have an apostrophe is stored in product names; null for any other word. */
export function gereshForms(word: string): { endings: string[]; name: string } | null;
/** The phrase with the product called by its other names ("סבון כלים" -> "נוזל כלים"). */
export function otherNames(phrase: string[]): string[][];
/** False for a phrase with Arabic letters: catalog names are Hebrew, so it can never match. */
export function isCatalogSearchTerm(term: unknown): boolean;
/** Other singular and plural forms of a Hebrew search word: name-word prefixes and whole words. */
export function hebrewWordForms(word: string): { prefixes: string[]; exact: string[] };
export function wordMatches(nameWord: string, term: string): boolean;
export function buildCatalog(products: unknown[]): Array<{ product: CatalogRecord; words: string[] }>;
export function searchCatalog(
  catalog: unknown[],
  options: { searchTerms: string | string[] }
): { searchTerms: string[]; totalCandidates: number; results: CatalogRecord[] };
