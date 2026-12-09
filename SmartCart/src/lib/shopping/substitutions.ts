import type { Db } from 'mongodb';
import type { CatalogRecord, ConstraintEvidence, EngineItem, RequirementCheck } from '@engine/engine-types.mjs';
import type { MatchResults } from '@engine/smartcart-matcher.mjs';
import { buildQuantityPriceOptions, type PurchaseOption } from '@engine/smartcart-quantity-price.mjs';
import { containerType, normalizeAmount, normalizeRequestedQuantity } from '@engine/smartcart-package.mjs';
import { corroborateRequirement, corroborateSizeRequirement, isKnownBrand } from '@engine/smartcart-requirement-evidence.mjs';
import { tokenize } from '@engine/smartcart-search.mjs';
import { storeDisplayName, storeKeyOf } from '@/lib/catalog/normalize';
import { isStoreRetailer } from '@/lib/checkout/types';
import { checkConnectedStock } from '@/lib/checkout/service';
import { isActiveStore } from '@/lib/catalog/production-stores';
import { siteGroup, supplierRanking } from '@/lib/catalog/supplier-search';
import { findProducts, findProductsByIds } from '@/lib/db/products.repository';
import { findStores } from '@/lib/db/stores.repository';
import { ValidationError } from '@/lib/shared/errors';
import { SPLIT_STORE_KEY, type Cart, type CartItem, type Quantity } from '@/lib/shared/types';
import { engineItemCore } from '@/lib/shopping/engine-items';
import { isCalculationFresh, shownBaskets } from '@/lib/shopping/optimizer';

// Substitutes for one cart line: other products the customer can pick in one store, priced for the
// line's quantity with the same package math as the basket. Products that do not prove a required
// attribute are still offered (labelled), because picking one is the customer's explicit choice;
// that requirement is then dropped from the line.

export interface StoreSubstitute {
  id: string;
  name: string;
  storeKey: string;
  packageCount: number;
  packageLabel: string;
  totalPriceIls: number;
  /** Requirements of the line this product does not prove (dropped if the customer picks it). */
  unmetRequirements: string[];
  preferencesMet: string[];
  /** The product the basket buys for this line right now. */
  current: boolean;
}

export interface SubstituteList {
  itemId: string;
  storeKey: string;
  stores: Array<{ storeKey: string; storeName: string }>;
  query: string | null;
  /** Only products the retailer's online store sells (checked on its website). */
  onlineOnly: boolean;
  substitutes: StoreSubstitute[];
}

// Checking a product on the store's website: Rami Levy answers for many barcodes at once,
// Shufersal needs one request per product.
const ONLINE_CHECKS = { rami_levy: 16, shufersal: 8 } as const;

/** Keep substitutes confirmed in the customer's connected store, in the same order. */
async function soldOnline<T extends StoreSubstitute>(
  db: Db, ownerId: string, storeKey: string, substitutes: T[], byId: Map<string, CatalogRecord>
): Promise<T[]> {
  const retailer = storeKey.split(':')[0]!;
  if (!isStoreRetailer(retailer)) return [];
  const pool = substitutes.filter(entry => !entry.current && byId.get(entry.id)?.productCode).slice(0, ONLINE_CHECKS[retailer]);
  if (!pool.length) return [];
  const offers = await checkConnectedStock(db, ownerId, retailer, pool.map(entry => ({
    productCode: byId.get(entry.id)!.productCode, name: entry.name, packageCount: entry.packageCount
  }))).catch(() => null);
  return pool.filter(entry => offers?.get(byId.get(entry.id)!.productCode)?.status === 'inStock');
}

const MILK = /(?<!\p{L})(?:חלב|(?:משקה|משקאות)\s+(?:סויה|שיבולת שועל|שקדים|אורז)|milk|حليب|لبن|молок\p{L}*)(?!\p{L})/iu;
// Plant drinks have no dairy fat percentage, so a "3%" asked of cow's milk does not apply to them.
const PLANT_DRINK = /(?<!\p{L})(?:(?:משקה|משקאות)\s+(?:סויה|שיבולת שועל|שקדים|אורז|קוקוס)|סויה|שיבולת שועל|soy|oat|almond|rice drink|coconut drink|حليب (?:الصويا|الشوفان|اللوز)|соев\p{L}*|овсян\p{L}*|миндальн\p{L}*)(?!\p{L})/iu;
const FAT_PERCENT = /^\s*\d+(?:[.,]\d+)?\s*[%٪]\s*$/u;
const NOT_DRINKING_MILK = /(?:אבקת חלב|חלב מרוכז|שוקולד חלב|milk powder|powdered milk|condensed milk|milk chocolate|حليب مكثف|حليب مجفف|сгущ[её]н|сухое молоко)/iu;

export function isMilkLine(item: CartItem): boolean {
  const names = [item.product, item.original?.product ?? '', ...item.searchTerms];
  return names.some(name => MILK.test(name)) && !names.some(name => NOT_DRINKING_MILK.test(name));
}

function milkReplacementQuantity(cart: Cart, item: CartItem): Quantity {
  if (normalizeAmount(item.quantity.amount, item.quantity.unit)?.family === 'volume') return item.quantity;
  const index = cart.calculation?.itemIds.indexOf(item.id) ?? -1;
  const products = shownBaskets(cart).parts.flatMap(basket => basket.items.filter(line => line.itemIndex === index).flatMap(line => line.products));
  const total = products.reduce<number | null>((amount, product) => {
    // A line bought in cartons counts each carton as one unit; the catalog size (1 l) stays in originalPackage.
    const original = product.originalPackage as { quantity?: unknown; unit?: unknown } | null;
    const pack = normalizeAmount(original?.quantity, original?.unit as string)?.family === 'volume'
      ? normalizeAmount(original?.quantity, original?.unit as string)
      : normalizeAmount(product.package.quantity, product.package.unit);
    return amount !== null && pack?.family === 'volume' ? amount + pack.amountBase * product.packageCount : null;
  }, 0);
  if (!total) throw new ValidationError('The current milk volume is unknown. Price the current line first or ask how many litres to keep.');
  return { amount: total, unit: 'ml' };
}

const MAX_SUBSTITUTES = 24;
const STOP_WORDS = new Set(['אני', 'רוצה', 'של', 'את', 'עם', 'משהו', 'תביא', 'תן', 'לי', 'במקום', 'החלף', 'תחליף', 'בבקשה', 'i', 'want', 'the', 'a', 'an', 'of', 'some', 'please', 'instead', 'with']);
const storeName = (storeKey: string) => {
  const [retailer = storeKey, , , storeId = ''] = storeKey.split(':');
  return storeDisplayName(retailer, storeId);
};

function catalogCheck(item: EngineItem, record: CatalogRecord, value: string, type: 'REQUIREMENT' | 'PREFERENCE'): RequirementCheck {
  const kind = isKnownBrand(value)
    ? 'BRAND'
    : item.constraintEvidence?.find(entry => entry.value === value && entry.type === type)?.kind ?? 'OTHER';
  const size = kind === 'OTHER' ? corroborateSizeRequirement(value, record, item) : null;
  const proof = size ?? corroborateRequirement(value, record, kind);
  const source = proof.evidenceSource;
  const evidenceSource = source === 'NAME' || source === 'MANUFACTURER' || source === 'PACKAGE' ? source : 'NONE';
  return {
    requirement: value, kind, evidenceSource, evidence: proof.evidence,
    result: 'conflict' in proof && proof.conflict ? 'CONTRADICTED' : proof.result
  };
}

/** Approval supplies the product identity. Catalog evidence still decides all constraints. */
export function approvedCatalogMatches(item: EngineItem, candidates: CatalogRecord[]): MatchResults {
  const results: MatchResults = { item, totalCandidates: candidates.length, matches: [], rejected: [], uncertain: [] };
  for (const product of candidates) {
    const requirementChecks = item.requirements.map(value => catalogCheck(item, product, value, 'REQUIREMENT'));
    const eligible = requirementChecks.every(check => check.result === 'MET');
    const preferencesMet = item.preferences.filter(value => catalogCheck(item, product, value, 'PREFERENCE').result === 'MET');
    (eligible ? results.matches : results.rejected).push({
      product, identityStatus: 'MATCH', requirementChecks, preferencesMet,
      reason: eligible ? 'Exact catalog product' : 'Catalog does not verify all required attributes'
    });
  }
  return results;
}

/** The line without its requirements: every candidate can be priced; requirements are checked separately. */
function withoutRequirements(item: CartItem): EngineItem {
  const core = engineItemCore(item);
  const { catalogProductCode: _pinned, ...rest } = core;
  return { ...rest, requirements: [], constraintEvidence: (core.constraintEvidence ?? []).filter(entry => entry.type === 'PREFERENCE') };
}

function unmetRequirements(item: CartItem, record: CatalogRecord): string[] {
  const core = engineItemCore(item);
  return item.requirements.filter(value => catalogCheck(core, record, value, 'REQUIREMENT').result !== 'MET');
}

/** Fixed-package purchase options for these products, priced for the line's quantity. */
function priceFor(item: CartItem, records: CatalogRecord[]): PurchaseOption[] {
  if (!records.length) return [];
  const priced = buildQuantityPriceOptions(approvedCatalogMatches(withoutRequirements(item), records));
  return priced.stores.flatMap(entry => entry.options).filter(option =>
    option.status === 'CALCULATED_FIXED_PACKAGES' && option.packageCount !== null && option.totalPriceIls !== null
  );
}

/** Stores the customer can pick substitutes in: the compared stores, or every catalog store. */
async function substituteStores(db: Db, cart: Cart): Promise<string[]> {
  const calculation = cart.calculation;
  if (calculation && isCalculationFresh(cart)) {
    const keys = [...calculation.result.storeComparisons, ...calculation.result.excludedStores].map(store => store.storeKey);
    if (keys.length) return [...new Set(keys)].sort();
  }
  return (await findStores(db)).map(store => store._id);
}

/** The store a line is bought in now, or the store the customer is looking at. */
function defaultStore(cart: Cart, itemId: string, stores: string[]): string | undefined {
  const index = cart.calculation?.itemIds.indexOf(itemId) ?? -1;
  const { parts } = shownBaskets(cart);
  const buying = parts.find(part => part.items.some(line => line.itemIndex === index))?.storeKey;
  const selected = cart.selectedStoreKey && cart.selectedStoreKey !== SPLIT_STORE_KEY ? cart.selectedStoreKey : undefined;
  return [buying, selected, parts[0]?.storeKey, stores[0]].find(key => key && stores.includes(key));
}

function currentProductIds(cart: Cart, itemId: string): Set<string> {
  const index = cart.calculation?.itemIds.indexOf(itemId) ?? -1;
  const { parts } = shownBaskets(cart);
  return new Set(parts.flatMap(part => part.items.filter(line => line.itemIndex === index).flatMap(line => line.products.map(product => product.productId))));
}

function queryWords(query: string): string[] {
  // Numbers stay ("1%" is tokenized as "1"): fat percentages and sizes matter.
  return [...new Set(tokenize(query).filter(word => (word.length >= 2 || /^\d/u.test(word)) && !STOP_WORDS.has(word)))].slice(0, 8);
}

interface Relevance {
  /** Words that name the product type ("חלב"); Hebrew product names usually start with it. */
  head: Set<string>;
  /** Other words worth matching: the customer's query, or the current product's name. */
  words: Set<string>;
  /** Unit family of the line (volume, mass, count), so milk in litres beats milk chocolate in grams. */
  family: string | null;
}

function relevanceScore(record: CatalogRecord, relevance: Relevance): number {
  const tokens = tokenize(record.name);
  const position = tokens.slice(0, 3).findIndex(word => relevance.head.has(word));
  const head = position === -1 ? 0 : 3 - position;
  const overlap = Math.min(4, tokens.filter(word => relevance.words.has(word)).length);
  const family = relevance.family && normalizeAmount(record.package?.quantity, record.package?.unit)?.family === relevance.family ? 3 : 0;
  return head * 2 + overlap + family;
}

function lineFamily(item: CartItem, current: CatalogRecord | undefined): string | null {
  const requested = item.quantity.unit === 'unspecified' ? null : normalizeRequestedQuantity(item.quantity);
  if (requested && containerType(item.quantity.unit) !== 'pack') return requested.family;
  return current ? normalizeAmount(current.package?.quantity, current.package?.unit)?.family ?? null : null;
}

/** The words to search the store's own website with: the customer's words, or the line's main search term. */
function siteQuery(item: CartItem, query: string | null): string {
  if (query) return queryWords(query).join(' ');
  return item.original ? item.original.product : (item.searchTerms[0] ?? item.product);
}

async function candidates(db: Db, item: CartItem, storeKey: string, query: string | null, current: CatalogRecord | undefined): Promise<{ records: CatalogRecord[]; relevance: Relevance }> {
  const family = lineFamily(item, current);
  if (query) {
    const words = queryWords(query);
    const relevance = { head: new Set(words.filter(word => /\p{L}/u.test(word)).slice(0, 2)), words: new Set(words), family: null };
    if (!words.length) return { records: [], relevance };
    // Products with the whole phrase, plus products with any of its letter words (spoken sentences are
    // rarely an exact name); ranking puts the ones sharing the most words first.
    const letterWords = words.filter(word => /\p{L}/u.test(word));
    const [exact, any] = await Promise.all([
      findProducts(db, { terms: [words.slice(0, 6).join(' ')], storeKeys: [storeKey], limit: 300 }),
      letterWords.length ? findProducts(db, { terms: letterWords, storeKeys: [storeKey], limit: 800 }) : Promise.resolve({ products: [] })
    ]);
    return { records: [...exact.products, ...any.products], relevance };
  }
  const phrases = [...item.searchTerms, item.original?.product ?? item.product].map(tokenize);
  const terms = [...new Set(phrases.map(words => words.find(word => /\p{L}/u.test(word))).filter((word): word is string => Boolean(word)))].slice(0, 4);
  const relevance = { head: new Set(terms), words: new Set([...phrases.flat(), ...(current ? tokenize(current.name) : [])]), family };
  if (!terms.length) return { records: [], relevance };
  const { products } = await findProducts(db, { terms, storeKeys: [storeKey], limit: 800 });
  return { records: products, relevance };
}

/** Substitutes for one cart line in one store, optionally matching the customer's own words. */
export async function itemSubstitutes(db: Db, cart: Cart, input: { itemId: string; storeKey?: string | null; query?: string | null; onlineOnly?: boolean; checkoutOwnerId?: string }): Promise<SubstituteList> {
  const item = cart.items.find(entry => entry.id === input.itemId);
  if (!item) throw new ValidationError('That item is no longer in the cart.');
  const stores = await substituteStores(db, cart);
  const storeKey = input.storeKey && stores.includes(input.storeKey) ? input.storeKey : defaultStore(cart, item.id, stores);
  if (!storeKey) throw new ValidationError('No store is available for substitutes yet.');
  const query = input.query?.trim().slice(0, 120) || null;

  const current = currentProductIds(cart, item.id);
  const currentRecord = current.size ? (await findProductsByIds(db, [...current])).values().next().value : undefined;
  // The catalog search finds every product with the words; the store's own website search knows
  // which of them shoppers mean ("קמח" -> plain white flour first), so its order leads.
  const [{ records, relevance }, site] = await Promise.all([
    candidates(db, item, storeKey, query, currentRecord),
    supplierRanking(db, storeKey, siteQuery(item, query))
  ]);
  const sitePosition = (id: string) => site.rank.get(id) ?? Number.POSITIVE_INFINITY;
  const unavailable = new Set(item.unavailableProductIds);
  const unique = [...new Map([...site.records, ...records]
    .filter(record => !record.package?.isWeighted && !unavailable.has(record._id))
    .map(record => [record._id, record])).values()];
  // Price only the most relevant candidates: pricing is cheap, but hundreds of names are not useful.
  const ranked = unique.map(record => ({ record, score: relevanceScore(record, relevance) }))
    .sort((a, b) => sitePosition(a.record._id) - sitePosition(b.record._id) || b.score - a.score)
    .slice(0, 100);
  const byId = new Map(ranked.map(({ record }) => [record._id, record]));
  const scores = new Map(ranked.map(({ record, score }) => [record._id, score]));
  const score = (record: CatalogRecord) => scores.get(record._id) ?? 0;

  const substitutes = priceFor(item, [...byId.values()]).map(option => {
    const record = byId.get(option.productId)!;
    return {
      id: option.productId,
      name: option.productName,
      storeKey: option.storeKey,
      packageCount: option.packageCount!,
      packageLabel: `${option.package.quantity} ${option.package.unit}`,
      totalPriceIls: option.totalPriceIls!,
      unmetRequirements: unmetRequirements(item, record),
      preferencesMet: option.preferencesMet,
      current: current.has(option.productId),
      score: score(record)
    };
  });
  // Bands of relevance first, so a cheap but unrelated product never outranks the right kind.
  const band = (value: number) => Math.floor(value / 3);
  // Typed or spoken words: the store's order for those words leads. Suggestions: products that keep
  // the line's requirements first, each group in the store's order.
  const siteOrder = (a: { id: string }, b: { id: string }) => {
    const left = siteGroup(site.rank.get(a.id));
    const right = siteGroup(site.rank.get(b.id));
    return left === right ? 0 : left < right ? -1 : 1;
  };
  substitutes.sort((a, b) =>
    Number(b.current) - Number(a.current) ||
    (query ? siteOrder(a, b) || band(b.score) - band(a.score) : 0) ||
    a.unmetRequirements.length - b.unmetRequirements.length ||
    siteOrder(a, b) ||
    band(b.score) - band(a.score) ||
    b.preferencesMet.length - a.preferencesMet.length ||
    a.totalPriceIls - b.totalPriceIls);

  const onlineOnly = Boolean(input.onlineOnly);
  const offered = onlineOnly
    ? input.checkoutOwnerId ? await soldOnline(db, input.checkoutOwnerId, storeKey, substitutes, byId) : []
    : substitutes;
  return {
    itemId: item.id,
    storeKey,
    stores: stores.map(key => ({ storeKey: key, storeName: storeName(key) })),
    query,
    onlineOnly,
    substitutes: offered.slice(0, MAX_SUBSTITUTES).map(({ score: _score, ...entry }) => entry)
  };
}

/**
 * Check a product the customer picked for a line and work out the line's new constraints: the
 * requirements the product does not prove are dropped, preferences stay soft.
 */
export async function substituteChoice(db: Db, cart: Cart, itemId: string, productId: string, keepMilkAmount = false): Promise<{
  product: CatalogRecord;
  quantity?: Quantity;
  requirements: string[];
  constraintEvidence: ConstraintEvidence[];
  dropped: string[];
}> {
  const item = cart.items.find(entry => entry.id === itemId);
  if (!item) throw new ValidationError('That item is no longer in the cart.');
  const product = (await findProductsByIds(db, [productId])).get(productId);
  if (item.unavailableProductIds?.includes(productId)) throw new ValidationError('That offer was reported out of stock.');
  if (product && !isActiveStore(storeKeyOf(product))) throw new ValidationError('That product is outside the current store comparison.');
  if (!product) throw new ValidationError('This product is no longer in the catalog.');
  const stores = await substituteStores(db, cart);
  if (!stores.includes(storeKeyOf(product))) throw new ValidationError('This product is from a store SmartCart does not compare.');
  if (product.package?.isWeighted) throw new ValidationError('Products sold by weight cannot be picked automatically.');
  const quantity = keepMilkAmount ? milkReplacementQuantity(cart, item) : undefined;
  const options = priceFor(quantity ? { ...item, quantity } : item, [product]);
  if (!options.length) {
    throw new ValidationError(`SmartCart cannot buy ${item.quantity.amount ? `${item.quantity.amount} ${item.quantity.unit}` : 'this amount'} with this product's packages. Change the amount first.`);
  }
  const dropped = unmetRequirements(item, product);
  if (quantity) {
    const target = normalizeRequestedQuantity(quantity)!;
    if (!MILK.test(product.name) || NOT_DRINKING_MILK.test(product.name) || !options.some(option => {
      const purchased = option.quantityToPurchase;
      return purchased?.normalizedUnit === 'ml' && purchased.normalizedAmount >= target.amountBase &&
        purchased.normalizedAmount <= (target.maxAmountBase ?? target.amountBase);
    })) throw new ValidationError('Choose a milk or milk-style drink whose packages keep the same total volume.');
    const kept = PLANT_DRINK.test(product.name) ? dropped.filter(value => !FAT_PERCENT.test(value)) : dropped;
    if (kept.length) throw new ValidationError(`The milk substitute must keep these requirements: ${kept.join(', ')}.`);
  }
  return {
    product,
    ...(quantity ? { quantity } : {}),
    requirements: item.requirements.filter(value => !dropped.includes(value)),
    constraintEvidence: item.constraintEvidence.filter(entry => !(entry.type === 'REQUIREMENT' && dropped.includes(entry.value))),
    dropped
  };
}
