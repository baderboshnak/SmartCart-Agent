
/**
 * SmartCart — local JSON Search Engine (NO MongoDB).
 *
 * Works with the existing smartcart-matcher.mjs:
 *   node smartcart-matcher.mjs search shopping-request.json catalog.json
 *
 * Or run this file on its own:
 *   node smartcart-search.mjs shopping-request.json catalog.json
 *
 * Searches ONLY product.name. It does NOT use attributes, manufacturer,
 * requirements, preferences, prices, scoring, or a result limit.
 * Product matching is a separate step performed by Gemini.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createItemContext, exactStoreKey, offerId } from './smartcart-pipeline-context.mjs';
import { assertShoppingPlanCoverage } from './smartcart-plan-validation.mjs';

const HEBREW_WORD = /^[א-ת]+$/u;

/** Shared by the in-memory engine and the MongoDB `searchTokens` field. */
export function tokenize(value) {
  const normalized = String(value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\p{Cf}]/gu, '')
    // Handle names like "חלב3%" as the words "חלב" and "3".
    .replace(/([\p{L}])([\p{N}])/gu, '$1 $2')
    .replace(/([\p{N}])([\p{L}])/gu, '$1 $2');

  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

// The letters that take an apostrophe (geresh) inside a loan word: ג'ל, צ'יפס, פיוז'ן.
const GERESH = "['’‘׳´`]";
const INNER_GERESH = new RegExp(`([גזצ])${GERESH}(?=[א-ת])`, 'gu');

/** The words of a search phrase, where "צ'יפס" is one word: "ציפס". `tokenize` splits it in two. */
export function searchWords(term) {
  return tokenize(String(term ?? '').replace(INNER_GERESH, '$1'));
}

/** The words of a product name, with its apostrophe words written whole first. */
export function catalogNameWords(name) {
  return [...new Set([...searchWords(name), ...tokenize(name)])];
}

/** The words to type into a store's own website search, which needs the apostrophe. */
export function websiteSearchWords(term) {
  // U+02BC is an apostrophe that counts as a letter, so the word stays whole.
  return tokenize(String(term ?? '').replace(INNER_GERESH, '$1ʼ')).map(word => word.replace(/ʼ/gu, "'"));
}

/**
 * The stores write "צ'יפס" and "ציפס" about equally often, and the stored name words split at the
 * apostrophe. For a word that may have one: `endings`, the stored words that can follow it, and
 * `name`, a pattern of the word with its apostrophe. Null for any other word.
 */
export function gereshForms(word) {
  if (!HEBREW_WORD.test(word)) return null;
  const places = [...word.matchAll(/[גזצ](?=[א-ת])/gu)];
  if (!places.length) return null;
  return {
    endings: places.map(({ index }) => word.slice(index + 1)),
    name: word.replace(/[גזצ](?=[א-ת])/gu, `$&${GERESH}?`)
  };
}

/**
 * Catalog names are Hebrew, with digits and some Latin brand words. A search phrase with Arabic
 * letters ("جبנת קשקבל", Gemini mixing scripts) can never match one.
 */
export function isCatalogSearchTerm(term) {
  return typeof term === 'string' && !/[؀-ۿݐ-ݿࢠ-ࣿ]/u.test(term);
}

/** Index the JSON records in memory. Keep original records unchanged. */
export function buildCatalog(products) {
  if (!Array.isArray(products)) {
    throw new TypeError('The catalog JSON must contain an array of products.');
  }
  return products
    .filter(product => product && typeof product.name === 'string' && product.name.trim())
    .map(product => ({ product, words: catalogNameWords(product.name) }));
}

const FINAL_LETTERS = new Map([['כ', 'ך'], ['מ', 'ם'], ['נ', 'ן'], ['פ', 'ף'], ['צ', 'ץ']]);
const REGULAR_LETTERS = new Map([...FINAL_LETTERS].map(([regular, final]) => [final, regular]));
const withFinal = stem => stem.slice(0, -1) + (FINAL_LETTERS.get(stem.at(-1)) ?? stem.at(-1));
const withRegular = word => word.slice(0, -1) + (REGULAR_LETTERS.get(word.at(-1)) ?? word.at(-1));

/**
 * Other singular and plural forms of a Hebrew search word, so either form finds the other:
 * "עגבניה" and "עגבניות", "בצלים" and "בצל", "ביצה" and "ביצים", "לימון" and "לימונים".
 * Stems of 4+ letters match the start of a name word, like every 4+ letter search word.
 * Shorter stems list whole words only, so "פסטה" does not also find "פסטו".
 */
function singularPluralForms(word) {
  const forms = { prefixes: [], exact: [] };
  if (!HEBREW_WORD.test(word)) return forms;
  const suffix = ['ים', 'ות', 'ה', 'י'].find(ending => word.endsWith(ending) && word.length - ending.length >= 3);
  if (suffix) {
    // Spelling with a doubled letter ("עגבנייה") shares the stem of "עגבניה".
    const stem = word.slice(0, -suffix.length).replace(/יי/gu, 'י').replace(/וו/gu, 'ו');
    if (stem.length >= 4) forms.prefixes.push(stem, withFinal(stem));
    // "ריבה" is written "ריבת" before another word: "ריבת תות".
    else if (suffix === 'ה') forms.exact.push(`${stem}ת`, `${stem}ים`, `${stem}ות`, `${stem}י`);
    else if (suffix !== 'י') forms.exact.push(withFinal(stem), `${stem}ה`, `${stem}י`, stem + (suffix === 'ים' ? 'ות' : 'ים'));
  } else if (/^..(?:ים|ות)$/u.test(word)) {
    // Two-letter stems: "חלות" and "חלה", "דגים" and "דג", "נרות" and "נר".
    const stem = word.slice(0, 2);
    forms.exact.push(withFinal(stem), word.endsWith('ות') ? `${stem}ה` : `${stem}י`);
  } else if (word.length >= 4 && withRegular(word) !== word) {
    forms.prefixes.push(withRegular(word));
  } else if (word.length === 3) {
    forms.exact.push(`${withRegular(word)}ים`, `${withRegular(word)}ות`);
    if (word.endsWith('ה')) forms.exact.push(`${word.slice(0, 2)}ות`);
  } else if (word.length === 2) {
    forms.exact.push(`${withRegular(word)}ים`, `${withRegular(word)}ות`);
  }
  const prefixes = [...new Set(forms.prefixes)].filter(prefix => prefix !== word);
  return { prefixes, exact: [...new Set(forms.exact)].filter(form => form !== word && !prefixes.some(prefix => form.startsWith(prefix))) };
}

// Words the stores' price lists really spell in more than one way, as the start of the word.
// A general rule would also join different words (חיתול "diaper" and חתול "cat").
const SPELLINGS = [
  ['שיבולת', 'שבולת'], ['איטרי', 'אטרי'], ['עיפרו', 'עפרו'], ['פירור', 'פרור'], ['חלווה', 'חלוה'], ['וופל', 'ופל'],
  ['אפייה', 'אפיה'], ['שתייה', 'שתיה'], ['פיטרי', 'פטרי'], ['קינמון', 'קנמון'], ['באגט', 'בגט'], ['ברוקולי', 'ברוקלי'],
  ['פטרוזיליה', 'פטרוזליה'], ['שוקולד', 'שוקלד'], ['קשקבל', 'קצקבל'], ['קורנפלקס', 'קורנפלייקס'], ['ספגטי', 'ספאגטי'],
  ['מוצרלה', 'מוצארלה'], ['קרואסון', 'קרוסון'], ['קטשופ', 'קטשאופ', 'קטשאפ'],
  // Two names for one product.
  ['ריבה', 'ריבת', 'ריבות', 'קונפיטור'], ['חיתול', 'טיטול'], ['מלוואח', 'מלאווח', 'מלווח']
];

/**
 * Other names of the same product, where the price lists use another word than shoppers do or
 * shorten it ("ר.עגבניות", "א.כביסה").
 */
const OTHER_NAMES = [
  ['סבון כלים', 'נוזל כלים'], ['שמנת מתוקה', 'שמנת להקצפה'], ['נייר כסף', 'רדיד אלומיניום', 'נייר אלומיניום'],
  ['חלב סויה', 'משקה סויה'], ['חלב שקדים', 'משקה שקדים'], ['חלב שיבולת שועל', 'משקה שיבולת שועל'], ['שיבולת שועל', 'קוואקר'],
  ['ארטיק', 'שלגון', 'קרחון'], ['מלפפון חמוץ', 'מלפפון במלח', 'מלפפון בחומץ'],
  ['מזון לחתולים', 'מזון לחתול', 'מעדן לחתול'], ['אוכל לחתולים', 'מזון לחתול', 'מעדן לחתול'],
  ['מזון לכלבים', 'מזון לכלב', 'מעדן לכלב'], ['אוכל לכלבים', 'מזון לכלב', 'מעדן לכלב'],
  ['גל כביסה', 'נוזל כביסה'], ['אבקת כביסה', 'א כביסה'], ['רסק עגבניות', 'ר עגבניות']
].map(group => group.map(name => name.split(' ')));

/** A search phrase with the product called by its other names; the phrase's other words stay. */
export function otherNames(phrase) {
  for (const group of OTHER_NAMES) {
    const named = group.find(name => name.every(word => phrase.some(asked => wordMatches(asked, word))));
    if (!named) continue;
    const rest = phrase.filter(asked => !named.some(word => wordMatches(asked, word)));
    return group.filter(name => name !== named).map(name => [...name, ...rest]);
  }
  return [];
}

/** The start of the word in every spelling the catalogs use, and the word itself in a short one ("ופלים"). */
function spellingForms(word) {
  for (const group of SPELLINGS) {
    const start = [...group].sort((a, b) => b.length - a.length).find(spelling => word.startsWith(spelling));
    if (!start) continue;
    const rest = word.slice(start.length);
    // Another ending is only singular or plural; anything longer is another product ("ופלון").
    const inflected = /^(?:ים|ות|י|ה|ן|נות|נים)?$/u.test(rest);
    const short = group.filter(spelling => spelling.length < 4).map(spelling => spelling + rest);
    return {
      prefixes: group.filter(spelling => spelling.length >= 4).map(spelling => inflected ? spelling : spelling + rest),
      exact: short.flatMap(other => [other, ...singularPluralForms(other).exact])
    };
  }
  return { prefixes: [], exact: [] };
}

/**
 * Other ways a product name may write a Hebrew search word: its singular and plural forms, and its
 * other spellings. `prefixes` match the start of a name word, `exact` the whole word.
 */
export function hebrewWordForms(word) {
  const forms = [singularPluralForms(word), spellingForms(word)];
  const prefixes = [...new Set(forms.flatMap(form => form.prefixes))].filter(prefix => prefix !== word);
  return {
    prefixes,
    exact: [...new Set(forms.flatMap(form => form.exact))].filter(form => form !== word && !prefixes.some(prefix => form.startsWith(prefix)))
  };
}

/** One search word against one product-name word. */
export function wordMatches(nameWord, term) {
  if (nameWord === term || (term.length >= 4 && nameWord.startsWith(term))) return true;
  const { prefixes, exact } = hebrewWordForms(term);
  return exact.includes(nameWord) || prefixes.some(prefix => nameWord.startsWith(prefix));
}

/**
 * A search phrase matches when every word in it appears in the product name.
 * A word may also match the START of a longer product-name word, but only for
 * queries with at least 4 characters (to avoid excessive short-word matches).
 * A Hebrew word also matches its other singular and plural forms (hebrewWordForms).
 * Multiple search phrases are alternatives (OR), maximizing recall.
 */
function phraseMatches(nameWords, phraseWords) {
  return phraseWords.every(term => nameWords.some(word => wordMatches(word, term)));
}

/** Return ALL matching products, without scores, ranking, or a fixed limit. */
export function searchCatalog(catalog, { searchTerms } = {}) {
  const terms = typeof searchTerms === 'string' ? [searchTerms] : searchTerms;
  if (!Array.isArray(terms)) {
    throw new TypeError('searchTerms must be a string or array of strings.');
  }

  const queries = terms
    .filter(term => typeof term === 'string')
    .map(searchWords)
    .filter(words => words.length)
    .flatMap(words => [words, ...otherNames(words)]);

  if (!queries.length) throw new Error('No usable search terms provided.');

  // Accept either a prebuilt index or the original JSON product array.
  const index = catalog.length && catalog[0]?.words && catalog[0]?.product
    ? catalog
    : buildCatalog(catalog);

  const results = [];
  const seen = new Map();

  for (const row of index) {
    if (!queries.some(query => phraseMatches(row.words, query))) continue;

    // Preserve separate store offers even if they have the same productCode.
    const id = offerId(row.product);
    if (id) {
      const key = JSON.stringify([exactStoreKey(row.product), id]);
      const records = seen.get(key) ?? new Set();
      const record = JSON.stringify(row.product);
      if (records.has(record)) continue;
      records.add(record);
      seen.set(key, records);
    }
    results.push(row.product); // Entire original object, price/store info intact.
  }

  return {
    searchTerms: terms,
    totalCandidates: results.length,
    results
  };
}

async function main() {
  const [requestFile, catalogFile, itemArg = '0'] = process.argv.slice(2);
  if (!requestFile || !catalogFile) {
    console.log('Usage: node smartcart-search.mjs shopping-request.json catalog.json [itemIndex]');
    return;
  }

  const itemIndex = Number(itemArg);
  if (!Number.isInteger(itemIndex) || itemIndex < 0) {
    throw new Error('itemIndex must be a nonnegative integer.');
  }

  const request = JSON.parse(await readFile(requestFile, 'utf8'));
  assertShoppingPlanCoverage(request);
  const item = request.items?.[itemIndex];
  if (!item) throw new Error(`No shopping item at index ${itemIndex}.`);

  const products = JSON.parse(await readFile(catalogFile, 'utf8'));
  const found = searchCatalog(buildCatalog(products), {
    searchTerms: item.searchTerms
  });

  const output = {
    itemIndex,
    context: createItemContext(request, itemIndex),
    searchTerms: found.searchTerms,
    totalCandidates: found.totalCandidates,
    results: found.results
  };

  await writeFile('search-results.json', JSON.stringify(output, null, 2), 'utf8');
  console.log(`Products in JSON file: ${products.length}`);
  console.log(`Search candidates: ${found.totalCandidates}`);
  console.log('Saved: search-results.json');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
