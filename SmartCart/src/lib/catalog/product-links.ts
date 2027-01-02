import { interpretPackage, normalizeAmount } from '@engine/smartcart-package.mjs';
import { productWords, searchWords, writtenOut } from '@engine/smartcart-search.mjs';
import type { EngineItem } from '@engine/engine-types.mjs';

// Ten chains write the same barcode in ten ways: four of them cut the name at 20 letters, some leave the
// maker or the size out, and a few sizes are simply wrong. Read side by side, the lists complete and
// correct each other, so every store's offer of a barcode is described in the same, best known way.

/** One store's own description of a product. */
export interface ListedProduct {
  retailer: string;
  name: string;
  description?: string;
  manufacturer?: string;
  package: { quantity: number; unit?: string };
  doubtfulSize?: boolean;
}

/** The best known description of a barcode. */
export interface BarcodeDetails {
  name: string;
  manufacturer?: string;
  /** Absent when no list gives a size. */
  package?: { quantity: number; unit: string };
  searchTokens: string[];
}

/** Chains whose published names stop at this many letters, often inside a word. */
const NAME_LIMITS: Readonly<Record<string, number>> = { carrefour: 20, quik: 20, keshet_teamim: 20, politzer: 20, shufersal: 24 };
/** With equally good names, the chains that write whole words come first. */
const NAME_QUALITY: Readonly<Record<string, number>> = { rami_levy: 0.6, tiv_taam: 0.5, victory: 0.3, mahsanei_hashuk: 0.2, het_cohen: 0.1 };
const ANY_ITEM = { product: '', searchTerms: [], requirements: [], preferences: [], quantity: { amount: 0, unit: 'unspecified' } } as unknown as EngineItem;
const letterWords = (text: string) => [...new Set(searchWords(text).filter(word => /\p{L}{2,}/u.test(word)))];
const sameWord = (a: string, b: string) => a === b || (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a)));
const textsOf = (product: ListedProduct) => [product.name, product.description].filter((text): text is string => Boolean(text));
const hasSize = ({ package: size }: ListedProduct) => !(size.quantity === 1 && size.unit === 'unit');

interface Size { quantity: number; unit: string }

/** The weight or volume a text states, or null. A pack of several counts as its total. */
function statedSize(text: string) {
  const { packageAmount, packageInterpretation } = interpretPackage({ name: text, package: { quantity: 1, isWeighted: false } }, ANY_ITEM, null);
  return packageAmount && packageAmount.family !== 'count' && packageInterpretation.status !== 'AMBIGUOUS' ? packageAmount : null;
}

/** The size most lists and names agree on. */
function agreedSize(products: ListedProduct[]): Size | undefined {
  const votes = new Map<string, { votes: number; listed: boolean; size: Size; family: string; amountBase: number }>();
  const vote = (family: string, amountBase: number, size: Size, weight: number, listed: boolean) => {
    const key = `${family}:${amountBase}`;
    const entry = votes.get(key) ?? { votes: 0, listed: false, size, family, amountBase };
    entry.votes += weight;
    entry.listed ||= listed;
    votes.set(key, entry);
  };
  for (const product of products) {
    const amount = hasSize(product) ? normalizeAmount(product.package.quantity, product.package.unit) : null;
    if (amount) vote(amount.family, amount.amountBase, { quantity: product.package.quantity, unit: product.package.unit! }, product.doubtfulSize ? 0.4 : 1, true);
    // A store's own text counts like another list, once.
    const stated = new Map(textsOf(product).flatMap(text => {
      const size = statedSize(text);
      return size ? [[`${size.family}:${size.amountBase}`, size] as const] : [];
    }));
    for (const { family, amountBase, base } of stated.values()) vote(family, amountBase, { quantity: amountBase, unit: base }, 1, false);
  }
  // "70 טבליות" in a name has no unit to read, but it tells 70 pieces from one litre.
  const numbers = new Set(products.flatMap(product => textsOf(product).flatMap(text => (text.match(/\d+(?:\.\d+)?/gu) ?? []).map(Number))));
  for (const entry of votes.values()) if (numbers.has(entry.size.quantity) || numbers.has(entry.amountBase)) entry.votes += 0.5;
  const sizes = [...votes.values()];
  const [best, ...rest] = (sizes.some(size => size.listed) ? sizes.filter(size => size.listed) : sizes)
    .sort((a, b) => b.votes - a.votes || b.amountBase - a.amountBase);
  if (!best) return undefined;
  // A six-pack of 1.5 litres is 1.5 litres in one list and 9 in another: the whole pack is what is sold.
  // Names alone do not prove it, because some describe the carton the store orders ("12*150 גרם").
  const isPack = sizes.some(size => size.listed) && products.some(product => textsOf(product).some(text => /(?:שליש|רביע|חמיש|שיש|שמינ)י|מארז|מאגדת|\d\s*[*xX×]|[*xX×]\s*\d/u.test(text)));
  const whole = isPack && rest.find(({ family, amountBase }) => family === best.family &&
    amountBase / best.amountBase >= 2 && amountBase / best.amountBase <= 48 && Number.isInteger(amountBase / best.amountBase));
  return whole ? whole.size : best.size;
}

/** How much of the product a text tells, in words that other lists confirm. */
function textScore(text: string, product: ListedProduct, ownName: boolean, others: string[][], size: Size | undefined): number {
  const words = letterWords(text);
  const confirmed = words.filter(word => others.some(list => list.some(other => sameWord(word, other)))).length;
  const last = searchWords(text).at(-1) ?? '';
  const limit = ownName ? NAME_LIMITS[product.retailer] : undefined;
  const cut = (/\p{L}/u.test(last) && others.some(list => list.some(word => word.length > last.length && word.startsWith(last)))) ||
    (limit !== undefined && [...text].length >= limit) || /["'(,.\-]$/u.test(text);
  const shortened = (text.match(/\p{L}{1,4}\.(?=\p{L})|\p{L}["״]\p{L}(?!\p{L})/gu) ?? []).length;
  const { packageAmount, packageInterpretation } = interpretPackage({ name: text, package: { quantity: 1, unit: 'unit', ...size, isWeighted: false } }, ANY_ITEM, null);
  const agreed = size ? normalizeAmount(size.quantity, size.unit) : null;
  // A name that gives another size than the agreed one would stop the product from being priced, or price it wrongly.
  const conflict = packageInterpretation.status === 'AMBIGUOUS' ||
    Boolean(agreed && packageAmount && packageAmount.family === agreed.family && packageAmount.amountBase !== agreed.amountBase);
  return confirmed * 2 + Math.min(words.length - confirmed, 4) * 0.4 +
    (!conflict && statedSize(text) ? 1 : 0) - (conflict ? 6 : 0) - (cut ? 2 : 0) -
    Math.min(shortened, 4) * 0.5 - (/[*{}~|^_\\]/u.test(text) ? 1 : 0) - (/מבצע|החזרות|למחיקה|לא פעיל/u.test(text) ? 3 : 0) +
    (NAME_QUALITY[product.retailer] ?? 0);
}

function agreedManufacturer(products: ListedProduct[]): string | undefined {
  const votes = new Map<string, number>();
  for (const { manufacturer } of products) if (manufacturer) votes.set(manufacturer, (votes.get(manufacturer) ?? 0) + 1);
  return [...votes].sort(([a, countA], [b, countB]) => countB - countA || a.length - b.length || (a < b ? -1 : 1))[0]?.[0];
}

/** Read what every list says about one barcode, or about one store's own product. */
export function barcodeDetails(products: ListedProduct[]): BarcodeDetails {
  const size = agreedSize(products);
  const words = products.map(product => letterWords(textsOf(product).join(' ')));
  let best = { name: products[0]!.name, score: -Infinity };
  products.forEach((product, index) => {
    const others = words.filter((_, other) => other !== index);
    for (const text of textsOf(product)) {
      const score = textScore(text, product, text === product.name, others.length ? others : [letterWords(product.name)], size);
      if (score > best.score || (score === best.score && text < best.name)) best = { name: text, score };
    }
  });
  const manufacturer = agreedManufacturer(products);
  return {
    name: writtenOut(best.name),
    ...(manufacturer ? { manufacturer } : {}),
    ...(size ? { package: size } : {}),
    searchTokens: productWords([best.name, ...products.flatMap(textsOf)], products.flatMap(product => product.manufacturer ?? []))
  };
}
