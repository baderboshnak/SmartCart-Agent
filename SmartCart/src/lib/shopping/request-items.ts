import { validateShoppingPlan, type ValidatedPlanItem } from '@engine/smartcart-request-plan.mjs';
import { REQUEST_UNITS, requestUnit, requiredQualifiersIn, shoppingDetailsIn } from '@engine/smartcart-request-coverage.mjs';
import { isCatalogSearchTerm } from '@engine/smartcart-search.mjs';
import { CONTAINER_UNITS, containerType, normalizeRequestedQuantity } from '@engine/smartcart-package.mjs';
import { isKnownBrand } from '@engine/smartcart-requirement-evidence.mjs';
import { errorMessage, ValidationError } from '@/lib/shared/errors';
import type { CartItem, ConstraintEvidence, Quantity } from '@/lib/shared/types';

const HEBREW = /[֐-׿]/u;
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const fold = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();

/** Find a value in text as a whole word or phrase, ignoring case. Returns the text as written. */
export function findMention(text: string, value: string): string | null {
  const needle = value.normalize('NFKC').trim();
  if (!needle) return null;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(needle).replace(/\s+/gu, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu');
  return pattern.exec(text.normalize('NFKC'))?.[0] ?? null;
}

function findRecipeConstraint(text: string, value: string): string | null {
  // Hebrew customers use both forms for the same claim. An added-sugar claim is distinct.
  if (/^(?:בלי|ללא)\s+סוכר$/u.test(value.trim())) {
    return /(?<![\p{L}\p{N}])(?:בלי|ללא)\s+סוכר(?![\p{L}\p{N}]|\s+מוסף(?:$|[^\p{L}]))/u.exec(text)?.[0] ?? null;
  }
  return findMention(text, value);
}

/** A quote must appear in the user's latest message (case and spacing are ignored). */
export function assertUserQuote(userMessage: string, quote: string | undefined, purpose: string): string {
  const value = quote?.trim() ?? '';
  if (!value) {
    throw new ValidationError(`${purpose} needs userQuote: the exact words from the user's latest message that ask for it. ` +
      'If the latest message does not ask for this change, do not make it: the items already added keep their constraints.');
  }
  if (!fold(userMessage).includes(fold(value))) {
    throw new ValidationError(`${purpose}: userQuote "${value.slice(0, 80)}" is not in the user's latest message. Copy the words exactly, or do not make this change.`);
  }
  return value;
}

const plainMarks = (value: string) => value.replace(/['׳’‘`´]/gu, "'").replace(/["״“”„]/gu, '"');

/** The customer's own characters for a quote that differs only in its marks: קוטג' for קוטג׳. */
function asWritten(text: string, quote: string): string {
  const index = quote ? plainMarks(text).indexOf(plainMarks(quote)) : -1;
  return index === -1 ? quote : text.slice(index, index + quote.length);
}

/**
 * Settle what the wording itself decides, instead of asking Gemini to send the whole list again:
 * quote marks, a stated qualifier missing from constraintEvidence ("3%"), and a percentage left
 * inside the product name, which is a requirement and not part of what the product is.
 */
function settleExtraction(item: ExtractedItemArgs, requestText: string): ExtractedItemArgs {
  const sourceText = asWritten(requestText, item.sourceText);
  const constraintEvidence = (item.constraintEvidence ?? []).map(entry => ({ ...entry, sourceText: asWritten(sourceText, entry.sourceText) }));
  for (const qualifier of requiredQualifiersIn(sourceText)) {
    if (constraintEvidence.some(entry => fold(entry.sourceText).includes(fold(qualifier)))) continue;
    constraintEvidence.push({ type: 'REQUIREMENT', kind: isKnownBrand(qualifier) ? 'BRAND' : 'OTHER', sourceText: qualifier });
  }
  let product = asWritten(sourceText, item.product);
  for (const { sourceText: qualifier } of constraintEvidence) {
    if (!/^\d+(?:[.,]\d+)?\s*[%٪]$/u.test(qualifier) || !product.endsWith(` ${qualifier}`)) continue;
    product = product.slice(0, -qualifier.length).trim();
  }
  return { ...item, sourceText, product, constraintEvidence };
}

function spansOf(text: string, quote: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const needle = quote.trim();
  if (!needle) return spans;
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + 1)) {
    spans.push({ start: index, end: index + needle.length });
  }
  return spans;
}

function isClauseBoundary(text: string, index: number): boolean {
  const char = text[index] ?? '';
  if (!/[,،;؛.!?\n]/u.test(char)) return false;
  // Decimal separators such as 1.5 or 1,5 are not clause boundaries.
  return !(/[.,،]/u.test(char) && /\d/u.test(text[index - 1] ?? '') && /\d/u.test(text[index + 1] ?? ''));
}

/**
 * Reject an extracted request span when the surrounding clause, or the clause right
 * after it, still contains quantities, qualifiers, "preferably" or "only" wording
 * that no operation covers. This catches a span such as "milk" taken from
 * "2 liters of 3% milk".
 */
export function assertNoUnassignedDetails(userMessage: string, requestText: string, coveredQuotes: string[]): void {
  const span = spansOf(userMessage, requestText)[0];
  if (!span) throw new ValidationError('requestText must be copied verbatim from the user\'s latest message.');
  // UTF-16 code units, matching the indexes returned by indexOf.
  const masked = userMessage.split('');
  for (const quote of [requestText, ...coveredQuotes]) {
    for (const covered of spansOf(userMessage, quote)) {
      for (let index = covered.start; index < covered.end; index++) masked[index] = ' ';
    }
  }
  let left = span.start;
  while (left > 0 && !isClauseBoundary(userMessage, left - 1)) left--;
  let right = span.end;
  while (right < userMessage.length && !isClauseBoundary(userMessage, right)) right++;
  let nextEnd = right;
  if (right < userMessage.length && /[,،]/u.test(userMessage[right]!)) {
    nextEnd = right + 1;
    while (nextEnd < userMessage.length && !isClauseBoundary(userMessage, nextEnd)) nextEnd++;
  }
  const maskedText = masked.join('');
  const nearby = `${maskedText.slice(left, span.start)} ${maskedText.slice(span.end, nextEnd)}`;
  const details = shoppingDetailsIn(nearby);
  if (details.length) {
    throw new ValidationError(
      `Shopping details next to requestText are not assigned to any item: ${[...new Set(details.map(detail => JSON.stringify(detail.text)))].join(', ')}. ` +
      'Copy the complete wording of every item (amounts, percentages, brands, "preferably"/"only" clauses) into requestText, ' +
      'or cover that wording with another tool call in the same turn (for example setBudget for "under ₪50").'
    );
  }
}

export interface ExtractedItemArgs {
  sourceText: string;
  product: string;
  coreSearchTerm: string;
  searchTerms?: string[];
  constraintEvidence?: Array<{ type: 'REQUIREMENT' | 'PREFERENCE'; kind: 'BRAND' | 'OTHER'; sourceText: string }>;
  quantity: { amount: number; unit: string; maxAmount?: number };
}

/** Validate direct shopping items with the engine's exact source-span validator. */
// Words that ask for an unspecified product: "something tasty", "משהו מתוק", "شي طيب".
// Hebrew and Arabic words may carry a one- or two-letter prefix ("ומשהו", "وشي").
// "something like X" names a product by example, so it is allowed.
const VAGUE_PRODUCT = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:something|anything|whatever|stuff|что[- ](?:то|нибудь)|[ושהבלמכ]{0,2}(?:משהו|כלשהו|כלשהי|איזשהו|איזושהי)|و?(?:شي|شيء|اشي|إشي|حاجة))` +
  String.raw`(?![\p{L}\p{N}])(?!\s+(?:like|similar|вроде|наподобие|כמו|בסגנון|مثل|زي))`,
  'iu'
);

/** True when the wording asks for an unspecified product instead of naming one. */
export function isVagueProductRequest(text: string): boolean {
  return VAGUE_PRODUCT.test(text);
}

// A question about which version of a product: "Which type of chicken?", "What brand?",
// "איזה סוג עוף?", "أي نوع جبنة؟".
const VERSION_QUESTION = new RegExp(String.raw`(?<![\p{L}])(?:${[
  String.raw`(?:which|what)\s+(?:types?|kinds?|sorts?|brands?|flavou?rs?|sizes?|variet(?:y|ies)|cuts?|fat\s+(?:level|content|percentage))`,
  String.raw`(?:preferred|particular|specific)\s+(?:types?|kinds?|brands?|flavou?rs?|sizes?|variet(?:y|ies))`,
  String.raw`[במ]?(?:איזה|איזו|אילו)\s+(?:סוג|סוגי|מותג|טעם|גודל|אחוז|אחוזי)`,
  String.raw`אחוזי?\s+שומן`,
  String.raw`(?:أي|اي|شو|ايش|ما)\s+(?:نوع|ماركة|علامة|نكهة|حجم|طعم)`,
  String.raw`نسبة\s+(?:الدسم|الدهون)`
].join('|')})(?![\p{L}])`, 'iu');

// General categories, where asking which product is right: "a drink", "meat", "vegan products".
const CATEGORY_REQUEST = new RegExp(String.raw`(?<![\p{L}])(?:${[
  String.raw`[ושהבלמכ]{0,2}(?:שתייה|שתיה|משקה|משקאות|חטיף|חטיפים|נשנוש|נשנושים|אוכל|בשר|דג|דגים|פרי|פירות|ירק|ירקות|קינוח|קינוחים|ממתק|ממתקים|מתוקים|מוצר|מוצרים|מוצרי)`,
  String.raw`drinks?|beverages?|snacks?|food|meat|fish|fruits?|vegetables?|veggies|desserts?|sweets|cand(?:y|ies)|dairy|groceries|products?|items?`,
  String.raw`و?(?:مشروب|مشروبات|سناك|تسالي|أكل|اكل|لحمة|لحم|سمك|فواكه|فاكهة|خضار|خضرة|حلويات|حلو|منتج|منتجات|أغراض|اغراض)`
].join('|')})(?![\p{L}])`, 'iu');

/**
 * True when a clarifying question asks which type, kind, brand, size or flavor of a product the
 * customer already named ("I want chicken" → "Which type of chicken?"). A named product is enough:
 * matching chooses among the catalog's versions. A vague request or a general category may be asked about.
 */
export function asksWhichVersion(question: string, message: string): boolean {
  return VERSION_QUESTION.test(question) && !isVagueProductRequest(message) && !CATEGORY_REQUEST.test(message);
}

const UNSTATED_QUANTITY = /has a quantity that wasn't specified in the request/u;
const isDefaultOne = (unit: string) => unit === 'units' || containerType(unit) !== undefined;

// A whole message can include separate planning and price-comparison sentences.
// Strip only recognized instructions outside the list. An unknown word, an item,
// a restriction, or a budget without a matching tool quote keeps the original text.
const FAMILY_INTRO = /^(?:אני )?(?:(?:רוצה|צריך|צריכה) )?(?:לעשות )?קניות(?: למשפחה(?: של \d+ (?:אנשים|נפשות))?)?(?: לשבוע)?[.!]$/u;
const PRICE_INSTRUCTION = /^(?:תשווה מחירים|(?:תמצא|תבחר)(?: לי)? (?:את )?(?:האפשרות|הסל) (?:הכי )?(?:ה)?זולה?|תשמור על הכמויות|(?:תנסה )?לקנות (?:את )?הכ[ו]?ל (?:מאותה חנות|בחנות אחת)|אם התקציב לא מספיק|תגיד לי בכמה חרגתי|תציע חלופות)[.!?]?$/u;

function isPriceInstruction(sentence: string): boolean {
  return sentence.split(/,\s*|\s+ו(?=ת)/u).every(part => PRICE_INSTRUCTION.test(part));
}

function shoppingClause(text: string, coveredQuotes: string[]): string {
  const sentences = text.split(/(?<=[.!?])\s+/u);
  if (sentences.length === 1) return text;
  let intro = sentences[0]!;
  for (const quote of coveredQuotes) {
    if (/^(?:בתקציב של|עד) \d+(?:[.,]\d+)? (?:שקל|שקלים|₪)$/u.test(quote)) intro = intro.replace(' ' + quote, '');
  }
  if (FAMILY_INTRO.test(intro)) sentences.shift();
  while (sentences.length > 1 && isPriceInstruction(sentences.at(-1)!)) sentences.pop();
  const clause = sentences.join(' ');
  return text.includes(clause) ? clause : text;
}

export function validateDirectItems(
  args: { requestText: string; items: ExtractedItemArgs[] },
  userMessage: string,
  coveredQuotes: string[] = []
): ValidatedPlanItem[] {
  const quote = asWritten(userMessage, args.requestText.trim());
  if (!quote || !userMessage.includes(quote)) {
    throw new ValidationError('requestText must be copied verbatim from the user\'s latest message.');
  }
  const requestText = shoppingClause(quote, coveredQuotes);
  const items = args.items.map(item => settleExtraction(item, requestText));
  const quantities = items.map(item => item.quantity);
  items.forEach((item, index) => {
    if (isVagueProductRequest(item.product) || isVagueProductRequest(item.sourceText)) {
      throw new ValidationError(
        `Item ${index + 1} ("${item.sourceText}") is not a specific product, so it cannot be searched or priced. ` +
        'Add only the specific products now, then call requestClarification once: ask which product they mean and offer 3-4 concrete options ' +
        'in the customer\'s language (for "something tasty with chocolate": chocolate bar, chocolate spread, chocolate cookies, chocolate milk). ' +
        'Do not call optimizeBasket before asking.'
      );
    }
  });
  const validate = (oneIsDefault: boolean) => validateShoppingPlan({
    items: items.map((item, index) => ({
      sourceText: item.sourceText,
      product: item.product,
      coreSearchTerm: item.coreSearchTerm,
      searchTerms: item.searchTerms ?? [],
      constraintEvidence: item.constraintEvidence ?? [],
      // Gemini sometimes represents the default one package as 1 unspecified, or as 1 unit or pack.
      quantity: quantities[index]!.amount === 1 && quantities[index]!.maxAmount === undefined &&
        (quantities[index]!.unit === 'unspecified' || (oneIsDefault && isDefaultOne(quantities[index]!.unit)))
        ? { amount: 0, unit: 'unspecified' } : quantities[index]!
    }))
  }, requestText);
  /**
   * "2 jars of honey" sent as 2 units: the amount is right and the wording itself names the kind
   * of package, so it is settled here instead of asking Gemini to send the whole list again.
   */
  const settleUnit = (error: unknown): boolean => {
    const stated = (error as { statedQuantity?: { index: number; amount: number; unit: string; certain: boolean } }).statedQuantity;
    const sent = stated && quantities[stated.index];
    if (!stated || !sent || sent.maxAmount !== undefined || (sent.amount === stated.amount && sent.unit === stated.unit)) return false;
    if (!stated.certain && (sent.amount !== stated.amount || !isDefaultOne(sent.unit) || !isDefaultOne(stated.unit))) return false;
    quantities[stated.index] = { amount: stated.amount, unit: stated.unit as typeof sent.unit };
    return true;
  };
  const settled = (oneIsDefault: boolean): ReturnType<typeof validate> => {
    try {
      return validate(oneIsDefault);
    } catch (error) {
      if (settleUnit(error)) return settled(oneIsDefault);
      throw error;
    }
  };
  let plan;
  try {
    plan = settled(false);
  } catch (error) {
    // "I want chocolate" with quantity 1 package: one package is what an unstated amount buys anyway.
    if (!UNSTATED_QUANTITY.test(errorMessage(error))) throw new ValidationError(`The extracted items do not match the request wording: ${errorMessage(error)}`);
    try {
      plan = settled(true);
    } catch (retry) {
      throw new ValidationError(`The extracted items do not match the request wording: ${errorMessage(retry)}`);
    }
  }
  assertNoUnassignedDetails(userMessage, requestText, coveredQuotes);
  return plan.items;
}

const QUANTITY_LIMITS: Record<string, number> = { mass: 50_000, volume: 50_000, count: 500 };

export function validateQuantity(quantity: { amount: number; unit: string; maxAmount?: number }, label = 'quantity'): Quantity {
  if (!REQUEST_UNITS.includes(quantity.unit)) throw new ValidationError(`${label} unit must be one of ${REQUEST_UNITS.join(', ')}.`);
  if (quantity.unit === 'unspecified') {
    if (quantity.amount !== 0 || quantity.maxAmount !== undefined) throw new ValidationError(`${label}: use amount 0 with unit "unspecified".`);
    return { amount: 0, unit: 'unspecified' };
  }
  const normalized = normalizeRequestedQuantity(quantity);
  if (!normalized) throw new ValidationError(`${label} must be a positive amount with a supported unit.`);
  const limit = QUANTITY_LIMITS[normalized.family] ?? 0;
  if ((normalized.maxAmountBase ?? normalized.amountBase) > limit) throw new ValidationError(`${label} is unrealistically large.`);
  return { amount: quantity.amount, unit: quantity.unit, ...(quantity.maxAmount === undefined ? {} : { maxAmount: quantity.maxAmount }) };
}

const NUMBER_WORDS = new Map([
  ['один', 1], ['одна', 1], ['два', 2], ['две', 2], ['трёх', 3], ['три', 3], ['четыре', 4], ['четверых', 4],
  ['пять', 5], ['пятерых', 5], ['шесть', 6], ['семь', 7], ['восемь', 8], ['девять', 9], ['десять', 10], ['двенадцать', 12],
  ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10],
  ['eleven', 11], ['twelve', 12], ['dozen', 12], ['twenty', 20],
  ['אחד', 1], ['אחת', 1], ['שניים', 2], ['שתיים', 2], ['שני', 2], ['שתי', 2], ['שלושה', 3], ['שלוש', 3],
  ['ארבעה', 4], ['ארבע', 4], ['חמישה', 5], ['חמש', 5], ['שישה', 6], ['שש', 6], ['שבעה', 7], ['שבע', 7], ['שמונה', 8],
  ['תשעה', 9], ['תשע', 9], ['עשרה', 10], ['עשר', 10], ['תריסר', 12], ['עשרים', 20],
  ['واحد', 1], ['اثنين', 2], ['اثنان', 2], ['تنين', 2], ['شخصين', 2], ['ثلاث', 3], ['ثلاثة', 3], ['تلات', 3], ['تلاتة', 3],
  ['أربع', 4], ['أربعة', 4], ['اربع', 4], ['اربعة', 4], ['خمس', 5], ['خمسة', 5], ['ست', 6], ['ستة', 6], ['سبع', 7], ['سبعة', 7],
  ['ثمانية', 8], ['تمانية', 8], ['تسع', 9], ['تسعة', 9], ['عشر', 10], ['عشرة', 10], ['عشرين', 20]
]);
// Hebrew and Arabic join prepositions and "and" to a number: "לארבעה אנשים", "ולשניים", "لأربعة أشخاص".
const JOINED_PREFIX = '(?:[ובלהמשכ]{1,2}|[وبلفك]{1,2})?';

function mentionsNumber(text: string, value: number): boolean {
  const digits = text.replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x0660));
  if (new RegExp(`(?<![\\d.,])${value}(?![\\d.,]\\d)`, 'u').test(digits)) return true;
  const words = [...NUMBER_WORDS].filter(([, number]) => number === value).map(([word]) => escapeRegex(word));
  return words.length > 0 &&
    new RegExp(`(?<![\\p{L}\\p{N}])${JOINED_PREFIX}(?:${words.join('|')})(?![\\p{L}\\p{N}])`, 'iu').test(text.normalize('NFKC'));
}

const HEADCOUNT_NUMBER = `(?:[0-9]{1,3}|${[...NUMBER_WORDS.keys()].map(escapeRegex).join('|')})`;
const HEADCOUNT_UNIT = '(?:people|persons?|guests?|servings?|attendees?|человек(?:а)?|гост(?:ь|я|ей)|порци(?:я|и|й)|אנשים|איש|אורחים|מנות|סועדים|משתתפים|أشخاص|اشخاص|شخص|ضيوف|أفراد|افراد|حصص)';
const HEADCOUNT_WITH_UNIT = new RegExp(`(?<![\\p{L}\\p{N}.,])${HEADCOUNT_NUMBER}\\s+${HEADCOUNT_UNIT}(?![\\p{L}\\p{N}])`, 'iu');
const HEADCOUNT_ONLY = new RegExp([
  '^(?:(?:actually|instead|вообще-то|точнее|בעצם|למעשה|في الواقع|بدل ذلك)[,،]?\\s+)?',
  "(?:(?:make (?:it|(?:that|the) (?:party|event|meal|plan|recipe))|change (?:it|the plan)|(?:the )?(?:party|event|meal|plan) (?:is|will be)|it(?:['’]s| is| will be)|ה(?:מסיבה|ארוחה|אירוע|מתכון|תוכנית) (?:היא|הוא)|ת(?:שנה|עשה|עדכן)(?: (?:את זה|את התוכנית))?|الحفلة (?:هي|ستكون)|اجعلها|خليها)\\s+)?",
  '(?<prefix>for\\s+|to\\s+|на\\s+|для\\s+|ל[-־]?\\s*|עבור\\s+|ل\\s*|لعدد\\s+)?',
  `(?<amount>${HEADCOUNT_NUMBER})(?:\\s+(?<unit>${HEADCOUNT_UNIT}))?[.!?؟]*$`
].join(''), 'iu');

function normalizeHeadcountText(text: string): string {
  return fold(text).replace(/ـ/gu, '')
    .replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/gu, digit => String(digit.charCodeAt(0) - 0x06f0));
}

// The sign or word after a number says what it counts: "200 שקל", "3%" and "125 גרם" are not people.
const COUNTED_NUMBER = new RegExp(
  `(?:(?<![\\d.,]|₪\\s*)\\d+(?:[.,]\\d+)?|(?<![\\p{L}\\p{N}])${JOINED_PREFIX}(?:${[...NUMBER_WORDS.keys()].map(escapeRegex).join('|')})(?![\\p{L}\\p{N}]))` +
  `\\s*(?<counted>[%٪₪]|[\\p{L}\\p{M}'׳"״]+)?`, 'giu');
const PRICE_OR_PERCENT = /^(?:[%٪₪]|ש["'׳״]*ח|שקל(?:ים)?|nis|ils|shekels?|شيكل|شيقل|شواكل|шек(?:ел(?:ь|я|ей))?)$/iu;

/** True when the text has a number that could be a headcount: not a price, a percentage or a product amount. */
function mayStateHeadcount(text: string): boolean {
  return [...normalizeHeadcountText(text).matchAll(COUNTED_NUMBER)].some(({ groups }) =>
    !groups?.counted || !(PRICE_OR_PERCENT.test(groups.counted) || requestUnit(groups.counted)));
}

/** A bare correction to a plan's size, such as "Actually, make it for 6". */
export function isHeadcountCorrection(message: string): boolean {
  const match = HEADCOUNT_ONLY.exec(normalizeHeadcountText(message));
  return Boolean(match?.groups?.prefix || match?.groups?.unit);
}

export function assertShoppingPlanHeadcount(message: string, quote: string, servings: number): void {
  const wording = normalizeHeadcountText(assertUserQuote(message, quote, 'Resizing a shopping plan'));
  const countPhrase = HEADCOUNT_WITH_UNIT.exec(wording)?.[0];
  const shortPhrase = HEADCOUNT_ONLY.exec(wording)?.groups;
  if (!(countPhrase && mentionsNumber(countPhrase, servings)) &&
      !(shortPhrase?.amount && (shortPhrase.prefix || shortPhrase.unit) && mentionsNumber(shortPhrase.amount, servings))) {
    throw new ValidationError('Quote the customer’s new headcount for this plan. Purchase amounts and budget limits do not specify a headcount.');
  }
}

/**
 * Recipe amounts are estimates, so near misses are corrected instead of refused: an "unspecified"
 * unit or a zero amount means one package, and part of a counted item (0.5 onion) is one whole item.
 * A container in Gemini's own plan ("1 bag of flour") is a count of sale packages: the customer
 * did not ask for that container, so any package of the ingredient will do. Bottles and cans are
 * counted one by one, because "6 bottles of water" are often sold as one six-pack.
 * Negative or missing amounts are still refused.
 */
function recipeQuantity(quantity: { amount: number; unit: string }): { amount: number; unit: string } {
  if (!(quantity.amount >= 0)) return quantity;
  if (quantity.unit === 'unspecified' || quantity.amount === 0) return { amount: 0, unit: 'unspecified' };
  if (quantity.unit === 'bottle' || quantity.unit === 'can') return { amount: Math.ceil(quantity.amount), unit: 'units' };
  if (CONTAINER_UNITS.includes(quantity.unit)) return { amount: Math.ceil(quantity.amount), unit: 'pack' };
  if (quantity.unit === 'units' && !Number.isInteger(quantity.amount)) return { amount: Math.ceil(quantity.amount), unit: 'units' };
  return quantity;
}

export interface RecipeArgs {
  requestText: string;
  dish: string;
  servings: number;
  servingsSource: 'EXPLICIT' | 'ASSUMED';
  ingredients: Array<{
    name: string;
    coreSearchTerm: string;
    searchTerms?: string[];
    quantity: { amount: number; unit: string };
    optional?: boolean;
    requirements?: string[];
    preferences?: string[];
    note?: string;
  }>;
  notes?: string;
}

export interface NewItemFields {
  product: string;
  catalogProductCode?: string;
  searchTerms: string[];
  requirements: string[];
  preferences: string[];
  constraintEvidence: ConstraintEvidence[];
  quantity: Quantity;
}

/**
 * Validate a Gemini-generated ingredient plan. Quantities are estimates; constraints
 * must be grounded in the customer's wording; products and prices never come from the plan.
 */
/**
 * `askedText` is the original request a choice answers ("pizza for 7" before "homemade from scratch"):
 * a headcount stated there is still the customer's own number. `latestMessage` is the answer itself.
 */
export function validateRecipePlan(args: RecipeArgs, userMessage: string, coveredQuotes: string[] = [], askedText?: string, latestMessage?: string): {
  plan: { dish: string; servings: number; servingsSource: 'EXPLICIT' | 'ASSUMED'; requestText: string; notes?: string };
  ingredients: Array<NewItemFields & { name: string; optional: boolean; note?: string }>;
} {
  const requestText = args.requestText.trim();
  if (!requestText || !userMessage.includes(requestText)) {
    throw new ValidationError('requestText must be copied verbatim from the user\'s latest message.');
  }
  if (!Number.isInteger(args.servings) || args.servings < 1 || args.servings > 100) {
    throw new ValidationError('servings must be a whole number between 1 and 100.');
  }
  let servingsSource = args.servingsSource;
  if (servingsSource === 'EXPLICIT' && ![requestText, askedText].some(text => text && mentionsNumber(text, args.servings))) {
    // "Pizza for 4" planned for 6 is refused. Without a headcount from the customer, 6 is an estimate and is saved as one.
    if ([userMessage, askedText, latestMessage].some(text => text && mayStateHeadcount(text))) {
      throw new ValidationError(`servingsSource is EXPLICIT but ${args.servings} servings is not stated in requestText. Use ASSUMED and tell the customer.`);
    }
    servingsSource = 'ASSUMED';
  }
  const required = args.ingredients.filter(ingredient => !ingredient.optional);
  if (!required.length) throw new ValidationError('A recipe plan needs at least one required ingredient.');
  const names = new Set<string>();
  const ingredients = args.ingredients.map((ingredient, index) => {
    const label = `ingredients[${index}] (${ingredient.name})`;
    const name = ingredient.name.trim();
    if (!name) throw new ValidationError(`${label} needs a name.`);
    if (names.has(fold(name))) throw new ValidationError(`${label} repeats an ingredient; combine the amounts instead.`);
    names.add(fold(name));
    const core = ingredient.coreSearchTerm.trim();
    if (!HEBREW.test(core) || !isCatalogSearchTerm(core)) throw new ValidationError(`${label} coreSearchTerm must be the ingredient's Hebrew name, in Hebrew letters only.`);
    const quantity = validateQuantity(recipeQuantity(ingredient.quantity), `${label} quantity`);
    const constraintEvidence: ConstraintEvidence[] = [];
    const ground = (values: string[] | undefined, type: 'REQUIREMENT' | 'PREFERENCE') => (values ?? []).map(value => {
      const written = findRecipeConstraint(requestText, value);
      if (!written) {
        throw new ValidationError(`${label} ${type.toLowerCase()} "${value}" is not in the customer's words. Only use constraints the customer stated.`);
      }
      constraintEvidence.push({ type, kind: isKnownBrand(written) ? 'BRAND' : 'OTHER', sourceText: written, value: written });
      return written;
    });
    const requirements = ground(ingredient.requirements, 'REQUIREMENT');
    const preferences = ground(ingredient.preferences, 'PREFERENCE');
    return {
      name,
      product: name,
      searchTerms: [...new Set([core, ...(ingredient.searchTerms ?? []).map(term => term.trim()).filter(Boolean).filter(isCatalogSearchTerm)])].slice(0, 6),
      requirements,
      preferences,
      constraintEvidence,
      quantity,
      optional: Boolean(ingredient.optional),
      ...(ingredient.note ? { note: ingredient.note.slice(0, 200) } : {})
    };
  });
  assertNoUnassignedDetails(userMessage, requestText, coveredQuotes);
  return {
    plan: {
      dish: args.dish.trim().slice(0, 80), servings: args.servings, servingsSource, requestText,
      ...(args.notes ? { notes: args.notes.slice(0, 300) } : {})
    },
    ingredients
  };
}

export interface ConstraintArgs {
  value: string;
  type: 'REQUIREMENT' | 'PREFERENCE';
  kind?: 'BRAND' | 'OTHER';
}

/**
 * Replace an item's constraints. New or reclassified values must appear in the user's
 * latest message. A mandatory requirement is removed only when the user names it.
 */
export function validateConstraintUpdate(item: CartItem, constraints: ConstraintArgs[], userMessage: string): {
  requirements: string[];
  preferences: string[];
  constraintEvidence: ConstraintEvidence[];
} {
  const seen = new Set<string>();
  const existing = new Map(item.constraintEvidence.map(entry => [fold(entry.value), entry]));
  const evidence: ConstraintEvidence[] = [];
  for (const constraint of constraints) {
    const key = fold(constraint.value);
    if (!key) throw new ValidationError('Constraint values cannot be empty.');
    if (seen.has(key)) throw new ValidationError(`Constraint "${constraint.value}" is repeated.`);
    seen.add(key);
    const previous = existing.get(key);
    if (previous && previous.type === constraint.type) {
      evidence.push(previous);
      continue;
    }
    const written = findMention(userMessage, constraint.value);
    if (!written) {
      throw new ValidationError(previous
        ? `Changing "${previous.value}" to a ${constraint.type.toLowerCase()} needs the user's explicit wording in the latest message.`
        : `Constraint "${constraint.value}" is not in the user's latest message. Only add constraints the customer stated.`);
    }
    const value = previous?.value ?? written;
    const kind = isKnownBrand(value) ? 'BRAND' : (constraint.kind ?? previous?.kind ?? 'OTHER');
    evidence.push({ type: constraint.type, kind, sourceText: previous?.sourceText ?? written, value });
  }
  for (const previous of item.constraintEvidence) {
    const kept = evidence.find(entry => fold(entry.value) === fold(previous.value));
    if (previous.type === 'REQUIREMENT' && (!kept || kept.type !== 'REQUIREMENT') && !findMention(userMessage, previous.value)) {
      throw new ValidationError(
        `"${previous.value}" is a mandatory requirement for ${item.product}. It can be relaxed only when the customer explicitly asks; ` +
        'keep it, or confirm with requestClarification.'
      );
    }
  }
  return {
    requirements: evidence.filter(entry => entry.type === 'REQUIREMENT').map(entry => entry.value),
    preferences: evidence.filter(entry => entry.type === 'PREFERENCE').map(entry => entry.value),
    constraintEvidence: evidence
  };
}

export function validateSearchTerms(terms: string[]): string[] {
  const cleaned = [...new Set(terms.map(term => term.trim()).filter(Boolean).filter(isCatalogSearchTerm))];
  if (!cleaned.length || cleaned.length > 6) throw new ValidationError('Provide 1 to 6 search terms.');
  if (!cleaned.some(term => HEBREW.test(term))) throw new ValidationError('Search terms must include a Hebrew phrase; catalog names are Hebrew.');
  if (cleaned.some(term => term.length > 60)) throw new ValidationError('Search terms must be short product phrases.');
  return cleaned;
}
