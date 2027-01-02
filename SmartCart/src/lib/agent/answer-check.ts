import { comparedStoreKeys, PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import type { RetailerLabelKey } from '@/lib/catalog/retailer-labels';
import { detectLanguage, LANGUAGES, type Language } from '@/lib/i18n/language';
import { messages } from '@/lib/i18n/messages';
import { escapeRegex } from '@/lib/shared/escape-regex';
import type { Cart, StoreDocument } from '@/lib/shared/types';
import { listCoverage } from '@/lib/shopping/list-coverage';
import { availableSplit, isCalculationFresh, shownBaskets } from '@/lib/shopping/optimizer';

/**
 * Deterministic checks of Gemini's final answer against the verified cart. A failing answer is
 * replaced by the verified summary, so a wrong price, store or claim never reaches the customer.
 * Product names and brands in free text are not checked: the basket card shows the verified ones.
 */
export type AnswerProblem = 'price' | 'amount' | 'store' | 'stock' | 'added' | 'language';

/** Remove only optional examples, never a price from a product line or a total. */
export function withoutPriceExamples(text: string): string {
  return text.replace(/[ \t]*\((?:למשל|לדוגמה|לדוגמא|for example|e\.g\.|مثلاً?|على سبيل المثال|например)(?=[,\s،])[^()\n]*\)/giu,
    example => example.match(QUOTED_PRICE) ? '' : example).trim();
}

const QUOTED_PRICE = /₪\s?(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s?(?:₪|ש"ח|ש״ח|שקלים|שקל|شيكل|شيقل|شواكل|NIS|ILS)/giu;
const COUNTED_AMOUNT = /(\d+(?:[.,]\d+)?)\s*(?:×\s*)?(?:packages?|packs?|units?|bottles?|cans?|loaves|loaf|liters?|litres?|ml|kg|grams?|יחידות|יחידה|אריזות|אריזה|חבילות|חבילה|בקבוקים|בקבוק|ליטרים|ליטר|גרם|ק"ג|ק״ג|קילו|מ"ל|מ״ל|عبوات|عبوة|زجاجات|زجاجة|لتر|غرام|كيلو)(?![\p{L}])/giu;
// SmartCart has no live stock information, so these claims are never true.
const STOCK_CLAIM = /\bguaranteed\b|\bin stock (?:right )?now\b|\bavailable right now\b|במלאי עכשיו|מובטח במלאי|متوفر الآن|مضمون التوفر/iu;
// "אינו זמין כרגע במלאי" about a product SmartCart only failed to recognise is just as untrue.
const OUT_OF_STOCK_CLAIM = /(?<!\p{L})(?:(?:לא|אינו|אינה|אינם|אינן|איננו|איננה|אין)\s+(?:(?!אם\s)\p{L}+\s+){0,3}במלאי|אזלו?|אזלה)(?!\p{L})|\bout of stock\b|\bsold out\b|\b(?:not|isn['’]t|aren['’]t) (?:currently )?in stock\b|(?:غير متوفرة?|نفدت?|نفذت?) (?:حاليا |حالياً )?(?:في|من) المخزون|нет в наличии|распродан/iu;
const ADDED_CLAIM = /(?:^|[^\p{L}])added\b|הוספתי|הוספנו|أضفت|أضفنا/iu;
// The chains SmartCart offers, by their names in every language. Hebrew and Arabic attach prefixes ("בוויקטורי").
const CHAINS = PRODUCTION_STORES.map(storeKey => {
  const retailer = storeKey.split(':')[0]!;
  const names = new Set(LANGUAGES.map(language => messages[language].retailerNames[retailer as RetailerLabelKey]));
  const anyName = [...names].map(name => escapeRegex(name).replace(/ /gu, '\\s?')).join('|');
  return { retailer, name: new RegExp(`(?<!\\p{L})[ובהלמכשוبلفكـ]{0,3}(?:ال)?(?:${anyName})(?!\\p{L})`, 'giu') };
});
const SENTENCE_END = /\n|[.!?؟](?=\s|$)/u;
// The total of a store that lacks products misleads unless the answer also says that something is missing.
const SAYS_MISSING = new RegExp([
  String.raw`missing|lack|without|unavailable|incomplete|(?:\bnot|n['’]t) (?:have|available|found|sold|carry|stock|sell)|\bno (?:single store|match)`,
  String.raw`חסר|(?<!\p{L})[וש]?אין(?!\p{L})|בלי|ללא|לא (?:נמצא|מצאתי|זמינ|קיימ|מוכר)|מתוך`,
  'ناقص|ينقص|تنقص|بدون|دون|غير متوفر|لا يوجد|لا توجد|ليس|لم أجد|من أصل',
  'не хватает|(?<!\\p{L})нет(?!\\p{L})|(?<!\\p{L})без(?!\\p{L})|отсутств|не наш|недостающ',
  String.raw`\d+ (?:out )?of (?:the )?\d+|\d+ из \d+`
].join('|'), 'iu');
const SAYS_SPLIT = /split|(?:two|both|several|different) (?:stores|orders)|separate order|פיצול|לפצל|מפוצל|מחולק|(?:כמה|שתי|שלוש|בין ה)\s?(?:חנויות|הזמנות)|הזמנות? נפרד|تقسيم|مقسّم|متجرين|طلبين|عدة متاجر|طلب منفصل|раздел|(?:двух|нескольких|разных) магазин|отдельн/iu;
const STORE_NUMBER = /(?:store|branch|סניף|فرع)\s*#?\s*(\d{2,4})(?!\d)/giu;
// "1 liter per package": the number must be a real package size, not just any amount.
const PACKAGE_SIZE = /(\d+(?:[.,]\d+)?)\s*(?:liters?|litres?|ml|kg|grams?|ליטרים|ליטר|מ"ל|מ״ל|גרם|ק"ג|ק״ג|קילו|لتر|مل|غرام|كيلو)\s*(?:per (?:package|pack|bottle|unit)|each|לאריזה|לכל אריזה|ליחידה|כל אחד|للعبوة|لكل عبوة|للوحدة)/giu;

const cents = (value: number) => Math.round(value * 100);
const parseNumber = (text: string) => Number(text.replace(',', '.'));
const westernDigits = (text: string) => text.replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x0660));

const PRICE_KEY = /price|total|ils$|budget|premium|saving/iu;
const AMOUNT_KEY = /count|quantity|amount/iu;

/**
 * Numbers the data states, as cents: prices from price fields, and amounts from quantity fields
 * with metric conversions (0.5 kg is also 500 g). Other numbers never vouch for an answer.
 */
interface Allowed { prices: Set<number>; amounts: Set<number>; sizes: Set<number> }

function collectNumbers(value: unknown, into: Allowed, key = '', parent = '') {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const conversions = [value, value * 1000, value / 1000].map(cents);
    if (PRICE_KEY.test(key)) into.prices.add(cents(value));
    if (AMOUNT_KEY.test(key)) conversions.forEach(entry => into.amounts.add(entry));
    if (key === 'quantity' && parent === 'package') conversions.forEach(entry => into.sizes.add(entry));
  } else if (Array.isArray(value)) {
    value.forEach(entry => collectNumbers(entry, into, key, parent));
  } else if (value && typeof value === 'object') {
    for (const [name, entry] of Object.entries(value)) collectNumbers(entry, into, name, key);
  }
}

function collectStrings(value: unknown, key: string, into: Set<string>) {
  if (Array.isArray(value)) value.forEach(entry => collectStrings(entry, key, into));
  else if (value && typeof value === 'object') {
    for (const [name, entry] of Object.entries(value)) {
      if (name === key && typeof entry === 'string' && entry.trim()) into.add(entry);
      else collectStrings(entry, key, into);
    }
  }
}

/** Every missing item is one that no store's price list matched, so no stock was ever checked for it. */
function onlyUnidentifiedMissing(cart: Cart): boolean {
  const calculation = cart.calculation && isCalculationFresh(cart) ? cart.calculation : null;
  if (!calculation || shownBaskets(cart).parts.length) return false;
  const { excludedStores } = calculation.result;
  // No store is listed at all when none of them has any of the items.
  const missing = new Set(excludedStores.length
    ? excludedStores.flatMap(store => store.missingItems.map(item => calculation.itemIds[item.itemIndex])) : calculation.itemIds);
  return missing.size > 0 && [...missing].every(id => calculation.itemDiagnostics.find(entry => entry.itemId === id)?.matched === 0);
}

/** The chains prices are quoted for: the last one named before the price in its sentence, or one right after it ("₪81 at Victory"). */
function chainsWithPrices(text: string): Set<string> {
  const mentions = CHAINS.flatMap(({ retailer, name }) => [...text.matchAll(name)]
    .map(match => ({ retailer, start: match.index, end: match.index + match[0].length }))).sort((a, b) => a.start - b.start);
  return new Set([...text.matchAll(QUOTED_PRICE)].flatMap(price => {
    const end = price.index + price[0].length;
    const before = mentions.findLast(mention => mention.end <= price.index);
    if (before && !SENTENCE_END.test(text.slice(before.end, price.index))) return [before.retailer];
    const after = mentions.find(mention => mention.start >= end);
    return after && after.start - end <= 15 && !SENTENCE_END.test(text.slice(end, after.start)) ? [after.retailer] : [];
  }));
}

export function answerProblems(text: string, context: {
  cart: Cart;
  language: Language;
  /** The customer's latest message: amounts the customer stated are fine to repeat. */
  message: string;
  /** Whether this run changed the cart. */
  cartChanged: boolean;
  /** Every store the customer can choose to compare. */
  stores: Pick<StoreDocument, '_id'>[];
}): AnswerProblem[] {
  const problems = new Set<AnswerProblem>();
  const { cart } = context;
  const calculation = cart.calculation && isCalculationFresh(cart) ? cart.calculation : null;
  const { parts, split: shownSplit } = shownBaskets(cart);
  const split = availableSplit(cart);
  const coverage = calculation?.verification.passed ? listCoverage(calculation.result, cart.mode) : null;

  const allowed: Allowed = { prices: new Set(), amounts: new Set(), sizes: new Set() };
  if (parts.length) {
    const { excludedStores, ...complete } = calculation!.result;
    collectNumbers({ ...complete, excludedStores: excludedStores.map(({ available: _partial, ...store }) => store) }, allowed);
  } else if (calculation?.result.cheapestOverBudgetIls) allowed.prices.add(cents(calculation.result.cheapestOverBudgetIls));
  if (split) collectNumbers(split, allowed);
  if (coverage && SAYS_MISSING.test(text)) collectNumbers(coverage.stores, allowed);
  // The customer's own prices and amounts may be repeated ("under ₪50", "2 liters"), but a bare
  // number such as the 3 in "3% milk" vouches for nothing.
  const message = westernDigits(context.message);
  for (const match of message.matchAll(QUOTED_PRICE)) allowed.prices.add(cents(parseNumber((match[1] ?? match[2])!)));
  for (const match of message.matchAll(COUNTED_AMOUNT)) allowed.amounts.add(cents(parseNumber(match[1]!)));
  if (cart.budget) allowed.prices.add(cents(cart.budget.amountIls));
  for (const item of cart.items) collectNumbers({ quantity: item.quantity }, allowed);

  // Verified product names may contain numbers ("1 ליטר"); they are checked as names, not amounts.
  const names = new Set<string>();
  if (calculation) collectStrings(calculation.result, 'productName', names);
  if (split) collectStrings(split, 'productName', names);
  let scanned = westernDigits(text);
  for (const name of [...names].sort((a, b) => b.length - a.length)) scanned = scanned.split(name).join(' ');

  for (const match of scanned.matchAll(QUOTED_PRICE)) {
    if (!allowed.prices.has(cents(parseNumber((match[1] ?? match[2])!)))) problems.add('price');
  }
  for (const match of scanned.matchAll(COUNTED_AMOUNT)) {
    if (!allowed.amounts.has(cents(parseNumber(match[1]!)))) problems.add('amount');
  }
  if (parts.length) {
    for (const match of scanned.matchAll(PACKAGE_SIZE)) if (!allowed.sizes.has(cents(parseNumber(match[1]!)))) problems.add('amount');
  }

  const offered = context.stores.map(store => store._id);
  const compared = calculation
    ? [...calculation.result.storeComparisons.map(store => store.storeKey), ...calculation.result.excludedStores.map(store => store.storeKey)]
    : comparedStoreKeys(cart) ?? offered;
  const retailersOf = (storeKeys: readonly string[]) => new Set(storeKeys.map(key => key.split(':')[0]));
  const known = { compared: retailersOf(compared), offered: retailersOf(offered) };
  const storeIds = new Set([...compared, ...offered].map(key => String(Number(key.split(':')[3]))));
  const priced = chainsWithPrices(scanned);
  const incomplete = (calculation?.result.excludedStores ?? []).filter(store => store.missingItems.length).map(store => store.storeKey);
  if (!shownSplit && !SAYS_MISSING.test(text) && !SAYS_SPLIT.test(text) && [...retailersOf(incomplete)].some(retailer => priced.has(retailer!))) problems.add('price');
  for (const { retailer, name } of CHAINS) {
    // Another store the customer can choose may be named, but it has no prices here. A store brand in a product name is not the store.
    if (known.compared.has(retailer) || !scanned.match(name) || [...names].some(product => product.match(name))) continue;
    if (!known.offered.has(retailer) || priced.has(retailer)) problems.add('store');
  }
  for (const match of scanned.matchAll(STORE_NUMBER)) if (!storeIds.has(String(Number(match[1])))) problems.add('store');

  if (STOCK_CLAIM.test(text) || (OUT_OF_STOCK_CLAIM.test(text) && onlyUnidentifiedMissing(cart))) problems.add('stock');
  if (!context.cartChanged && ADDED_CLAIM.test(text)) problems.add('added');
  const written = detectLanguage(text);
  if (written && written !== context.language) problems.add('language');
  return [...problems];
}
