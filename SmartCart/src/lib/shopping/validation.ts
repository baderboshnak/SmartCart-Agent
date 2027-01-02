import { exactStoreKey } from '@engine/smartcart-pipeline-context.mjs';
import { buysSalePackages, containerType, interpretPackage, normalizeAmount, normalizeRequestedQuantity } from '@engine/smartcart-package.mjs';
import { packsPrice, weighedPrice } from '@engine/smartcart-pack-price.mjs';
import { isLooseProduce, typicalUnitGrams } from '@engine/smartcart-produce-weights.mjs';
import { corroborateRequirement, corroborateSizeRequirement, isKnownBrand, productIdentityConflict } from '@engine/smartcart-requirement-evidence.mjs';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import type { Basket, BasketResult, SplitBasket } from '@engine/smartcart-basket-optimizer.mjs';
import type { Budget, ShoppingMode, VerificationReport } from '@/lib/shared/types';

const cents = (ils: number) => Math.round(ils * 100);
const MAX_REPORTED_FAILURES = 50;

/**
 * A weighed produce line: the catalog price per reference weight, pro-rated to exactly the requested
 * weight (or the typical weight of the requested pieces). Returns the line's cents, or null on failure.
 */
function weighedCents(offer: Basket['items'][number]['products'][number], record: CatalogRecord, item: EngineItem,
  requested: ReturnType<typeof normalizeRequestedQuantity>, label: string, fail: (message: string) => void): number | null {
  if (record.package?.isWeighted !== true) { fail(`${label}: product is not sold by weight in the catalog.`); return null; }
  if (!isLooseProduce(item)) { fail(`${label}: unverified weighted offer in a complete basket.`); return null; }
  if (offer.packageCount !== 1) { fail(`${label}: a weighed product is one line.`); return null; }
  if (!requested) { fail(`${label}: a weighed product needs a requested amount.`); return null; }
  const reference = interpretPackage(record, item, requested).packageAmount;
  if (!reference || !offer.priceReference || reference.amountBase !== normalizeAmount(offer.priceReference.quantity, offer.priceReference.unit)?.amountBase) {
    fail(`${label}: the price reference weight does not match the catalog.`);
    return null;
  }
  let wanted = requested.family === reference.family ? requested.amountBase : null;
  if (requested.family === 'count' && reference.family === 'mass' && !containerType(item.quantity?.unit)) {
    const grams = typicalUnitGrams(item);
    if (grams && offer.estimatedFromUnits?.gramsPerUnit === grams) wanted = requested.amountBase * grams;
  }
  const bought = normalizeAmount(offer.package.quantity, offer.package.unit);
  if (wanted === null || !bought || bought.family !== reference.family || Math.round(bought.amountBase * 1000) !== Math.round(wanted * 1000)) {
    fail(`${label}: the weighed amount does not match the request.`);
    return null;
  }
  const expected = weighedPrice(record.pricing, Math.round(reference.amountBase * 1000), Math.round(wanted * 1000)).cents;
  if (cents(offer.linePriceIls) !== expected) { fail(`${label}: estimated weighed price is not the catalog price for that weight.`); return null; }
  return expected;
}

function isUnspecified(item: EngineItem): boolean {
  const unit = String(item.quantity?.unit ?? '').trim().toLowerCase();
  return item.quantity?.amount === 0 && item.quantity?.maxAmount === undefined && (unit === 'unspecified' || unit === '');
}

/** Every distinct complete basket in an optimizer result. */
export function basketsIn(result: BasketResult): Basket[] {
  const all = [
    result.recommendedBasket, result.cheapestCompleteBasket, result.preferencesFirstBasket,
    ...result.storeComparisons.flatMap(store => [store.cheapest, store.preferencesFirst])
  ].filter((basket): basket is Basket => Boolean(basket));
  return [...new Set(all)];
}

/** What the stores outside the complete comparison do have from the list. */
export function partialBasketsIn(result: BasketResult): Basket[] {
  return [...new Set((result.excludedStores ?? []).flatMap(({ available }) => available ? [available.cheapest, available.preferencesFirst] : []))];
}

export function productIdsIn(result: BasketResult, ...splits: Array<SplitBasket | null | undefined>): string[] {
  const baskets = [...basketsIn(result), ...partialBasketsIn(result), ...splits.flatMap(split => split?.stores ?? [])];
  return [...new Set(baskets.flatMap(basket => basket.items.flatMap(line => line.products.map(product => product.productId))))];
}

function itemGroups(items: EngineItem[]): Map<string, number[]> {
  const groups = new Map<string, number[]>();
  items.forEach((item, index) => {
    const key = item.choiceGroup ?? `item-${index}`;
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  return groups;
}

/**
 * Check one store's basket. `partial` is one store's part of a split basket, or what a store with
 * missing items does have: it need not cover the whole list (the caller checks that), but every
 * line must still be exact.
 */
function verifyBasket(basket: Basket, items: EngineItem[], products: Map<string, CatalogRecord>, fail: (message: string) => void, partial = false): number {
  let lines = 0;
  const where = `${basket.storeKey}`;
  if (exactStoreKey(basket) !== basket.storeKey) fail(`${where}: basket store identity is inconsistent.`);

  // Every requested item, or exactly one alternative per choice group, appears exactly once.
  const seen = new Set<number>();
  for (const line of basket.items) {
    if (!Number.isInteger(line.itemIndex) || line.itemIndex < 0 || line.itemIndex >= items.length) fail(`${where}: unknown item index ${line.itemIndex}.`);
    if (seen.has(line.itemIndex)) fail(`${where}: item ${line.itemIndex} appears twice.`);
    seen.add(line.itemIndex);
  }
  for (const [group, indexes] of partial ? [] : itemGroups(items)) {
    const present = indexes.filter(index => seen.has(index)).length;
    if (present !== 1) fail(`${where}: ${group} must be bought exactly once (found ${present}).`);
  }

  let basketCents = 0;
  let basketPackages = 0;
  let basketPreferences = 0;
  for (const line of basket.items) {
    const item = items[line.itemIndex];
    if (!item) continue;
    const label = `${where} / ${item.product}`;
    if (line.item !== item.product) fail(`${label}: line names a different product.`);
    if (!line.products.length) fail(`${label}: line has no products.`);
    const requested = isUnspecified(item) ? null : normalizeRequestedQuantity(item.quantity);
    if (!isUnspecified(item) && !requested) fail(`${label}: requested quantity is invalid.`);
    let lineCents = 0;
    let lineTicks = 0;
    let linePackages = 0;
    // "2 packs" or "3 units" of liter cartons is checked as a number of whole sale packages.
    let packageCountLine = Boolean(requested);
    let weighedLine = false;
    for (const offer of line.products) {
      lines++;
      const record = products.get(offer.productId);
      if (!record) {
        fail(`${label}: product ${offer.productId} no longer exists in MongoDB.`);
        continue;
      }
      if (exactStoreKey(record) !== basket.storeKey) fail(`${label}: product ${offer.productId} belongs to another store.`);
      if (item.catalogProductCode && record.productCode !== item.catalogProductCode) fail(`${label}: product differs from the approved substitute.`);
      if (record.name !== offer.productName) fail(`${label}: product name differs from the catalog.`);
      const conflict = productIdentityConflict(item, record);
      if (conflict) fail(`${label}: ${conflict}.`);
      if (!Number.isSafeInteger(offer.packageCount) || offer.packageCount < 1) fail(`${label}: invalid package count.`);
      const unitCents = cents(record.pricing.listedPriceIls);
      if (cents(offer.listedUnitPriceIls) !== unitCents) fail(`${label}: unit price ₪${offer.listedUnitPriceIls} differs from the catalog ₪${record.pricing.listedPriceIls}.`);
      if (offer.identityStatus !== 'MATCH') fail(`${label}: product identity was not confirmed.`);
      const weighed = record.package?.isWeighted === true || offer.package?.isWeighted === true;
      let offerCents = packsPrice(record.pricing, record.deals, offer.packageCount).cents;
      if (weighed) {
        weighedLine = true;
        offerCents = weighedCents(offer, record, item, requested, label, fail) ?? Number.NaN;
      } else {
        if (cents(offer.linePriceIls) !== offerCents) fail(`${label}: line price is not the catalog price of ${offer.packageCount} packages.`);

        // Recompute package reconciliation (for example, a 12-egg carton) from the catalog record.
        const plain = interpretPackage(record, { ...item, quantity: { amount: 0, unit: 'unspecified' } }, null);
        const packagesWanted = Boolean(requested) && buysSalePackages(item.quantity?.unit, plain, record.package?.isWeighted);
        if (!packagesWanted) packageCountLine = false;
        const reconciled = packagesWanted ? plain : interpretPackage(record, item, requested);
        if (!reconciled.package || reconciled.package.quantity !== offer.package.quantity || reconciled.package.unit !== offer.package.unit) {
          fail(`${label}: package ${offer.package.quantity} ${offer.package.unit} does not match the catalog interpretation.`);
        }
        const amount = normalizeAmount(offer.package.quantity, offer.package.unit);
        if (!amount) fail(`${label}: unusable package quantity.`);
        else if (requested && !packagesWanted && amount.family !== requested.family) fail(`${label}: package unit does not match the requested unit.`);
        // One line may mix single cartons with a six-pack: each carton is one of the requested units.
        else lineTicks += (packagesWanted ? 1000 : Math.round(amount.amountBase * 1000)) * offer.packageCount;
      }

      // Mandatory requirements: exactly one MET check each, independently re-corroborated.
      for (const requirement of item.requirements) {
        const checks = offer.requirementChecks.filter(check => check.requirement === requirement);
        if (checks.length !== 1 || checks[0]!.result !== 'MET') {
          fail(`${label}: requirement "${requirement}" is not confirmed.`);
          continue;
        }
        const declared = item.constraintEvidence?.find(entry => entry.type === 'REQUIREMENT' && entry.value === requirement);
        const kind = isKnownBrand(requirement) ? 'BRAND' : (declared?.kind ?? checks[0]!.kind ?? 'OTHER');
        const size = kind === 'OTHER' ? corroborateSizeRequirement(requirement, record, item) : null;
        const proof = size ?? corroborateRequirement(requirement, record, kind);
        if (proof.result !== 'MET' || ('conflict' in proof && proof.conflict)) {
          fail(`${label}: catalog evidence no longer proves "${requirement}".`);
        }
      }
      if (offer.requirementChecks.length !== item.requirements.length) fail(`${label}: unexpected requirement checks.`);
      if (!offer.preferencesMet.every(preference => item.preferences.includes(preference))) fail(`${label}: unknown preference claimed.`);
      lineCents += offerCents;
      linePackages += offer.packageCount;
    }

    if (lineCents !== line.costCents || lineCents !== cents(line.totalPriceIls)) fail(`${label}: line total does not equal the sum of its products.`);
    if (linePackages !== line.packageCount) fail(`${label}: package count is inconsistent.`);
    if (weighedLine) {
      if (line.products.length !== 1) fail(`${label}: a weighed line holds one product.`);
    } else if (requested && packageCountLine) {
      if (linePackages < requested.amountBase) fail(`${label}: fewer packages than requested.`);
      if (requested.maxAmountBase !== null && linePackages > requested.maxAmountBase) fail(`${label}: more packages than the requested maximum.`);
    } else if (requested) {
      const minimum = Math.round(requested.amountBase * 1000);
      if (lineTicks < minimum) fail(`${label}: purchased quantity is below the requested amount.`);
      if (requested.maxAmountBase !== null && lineTicks > Math.round(requested.maxAmountBase * 1000)) fail(`${label}: purchased quantity exceeds the requested maximum.`);
    } else if (linePackages < 1) {
      fail(`${label}: no package purchased.`);
    }
    // A preference counts only when every selected package satisfies it.
    const satisfied = item.preferences.filter(preference => line.products.every(offer => offer.preferencesMet.includes(preference)));
    if (satisfied.length !== line.preferencesSatisfiedCount ||
        [...satisfied].sort().join('\u0000') !== [...line.preferencesSatisfied].sort().join('\u0000')) {
      fail(`${label}: satisfied preferences are inconsistent.`);
    }
    basketCents += lineCents;
    basketPackages += linePackages;
    basketPreferences += satisfied.length;
  }
  if (basketCents !== cents(basket.totalPriceIls)) fail(`${where}: basket total ₪${basket.totalPriceIls} does not equal the sum of its lines.`);
  if (basketPackages !== basket.packageCount) fail(`${where}: basket package count is inconsistent.`);
  if (basketPreferences !== basket.preferencesSatisfied) fail(`${where}: basket preference count is inconsistent.`);
  return lines;
}

/** A split basket: exact store parts, each group bought once across all parts, totals that add up. */
function verifySplit(split: SplitBasket, items: EngineItem[], products: Map<string, CatalogRecord>, budget: Budget | null, fail: (message: string) => void): number {
  let lines = 0;
  const storeKeys = new Set<string>();
  const seen = new Map<number, string>();
  for (const part of split.stores) {
    if (storeKeys.has(part.storeKey)) fail(`split: store ${part.storeKey} appears twice.`);
    storeKeys.add(part.storeKey);
    lines += verifyBasket(part, items, products, fail, true);
    for (const line of part.items) {
      if (seen.has(line.itemIndex)) fail(`split: item ${line.itemIndex} is bought in two stores.`);
      seen.set(line.itemIndex, part.storeKey);
    }
  }
  const missing = new Set(split.missingItems.map(item => item.itemIndex));
  for (const [group, indexes] of itemGroups(items)) {
    const present = indexes.filter(index => seen.has(index)).length;
    const reportedMissing = indexes.every(index => missing.has(index));
    if (present > 1 || (present === 0 && !reportedMissing) || (present === 1 && indexes.some(index => missing.has(index)))) {
      fail(`split: ${group} must be bought exactly once or reported missing (found ${present}).`);
    }
  }
  if (split.complete !== (missing.size === 0)) fail('split: completeness flag disagrees with the missing items.');
  if (split.storeCount !== split.stores.length) fail('split: store count is inconsistent.');
  const totalCents = split.stores.reduce((sum, part) => sum + cents(part.totalPriceIls), 0);
  if (totalCents !== cents(split.totalPriceIls)) fail('split: total does not equal the sum of its store parts.');
  if (split.packageCount !== split.stores.reduce((sum, part) => sum + part.packageCount, 0)) fail('split: package count is inconsistent.');
  if (split.preferencesSatisfied !== split.stores.reduce((sum, part) => sum + part.preferencesSatisfied, 0)) fail('split: preference count is inconsistent.');
  const limit = budget ? cents(budget.amountIls) - (budget.exclusive ? 1 : 0) : null;
  if ((limit !== null && totalCents > limit) !== split.overBudget) fail('split: budget flag is inconsistent.');
  return lines;
}

/**
 * Independent server-side verification of an optimizer result against fresh MongoDB
 * records. The agent's or optimizer's own claims are not trusted.
 */
export function verifyBasketResult(input: {
  result: BasketResult;
  split?: SplitBasket | null;
  items: EngineItem[];
  products: Map<string, CatalogRecord>;
  mode: ShoppingMode;
  budget: Budget | null;
}): VerificationReport {
  const failures: string[] = [];
  const fail = (message: string) => {
    if (failures.length < MAX_REPORTED_FAILURES) failures.push(message);
  };
  const { result, items, products, mode, budget } = input;
  const baskets = basketsIn(result);
  let checkedLines = 0;
  if (input.split) checkedLines += verifySplit(input.split, items, products, budget, fail);
  for (const basket of baskets) {
    checkedLines += verifyBasket(basket, items, products, fail);
    if (budget) {
      const limit = cents(budget.amountIls) - (budget.exclusive ? 1 : 0);
      if (cents(basket.totalPriceIls) > limit) fail(`${basket.storeKey}: basket exceeds the budget.`);
    }
  }
  const partialBaskets = partialBasketsIn(result);
  for (const store of result.excludedStores ?? []) {
    const missing = new Set(store.missingItems.map(item => item.itemIndex));
    for (const basket of store.available ? new Set([store.available.cheapest, store.available.preferencesFirst]) : []) {
      if (basket.storeKey !== store.storeKey) fail(`${store.storeKey}: its available items belong to another store.`);
      checkedLines += verifyBasket(basket, items, products, fail, true);
      // Each item is either bought once or named as missing, never both and never silently left out.
      for (const [group, indexes] of itemGroups(items)) {
        const present = basket.items.filter(line => indexes.includes(line.itemIndex)).length;
        if (present !== (indexes.every(index => missing.has(index)) ? 0 : 1)) fail(`${store.storeKey}: ${group} must be bought once or reported missing.`);
      }
    }
  }

  const variants = result.storeComparisons.flatMap(store => [store.cheapest, store.preferencesFirst]);
  const recommended = result.recommendedBasket;
  if (result.noCompleteBasket !== !recommended) fail('Completeness flag disagrees with the recommendation.');
  if (recommended && variants.length) {
    const cheapestCents = Math.min(...variants.map(basket => cents(basket.totalPriceIls)));
    if (!result.cheapestCompleteBasket || cents(result.cheapestCompleteBasket.totalPriceIls) !== cheapestCents) {
      fail('The cheapest basket is not the lowest-priced complete basket.');
    }
    const bestPreferences = Math.max(...variants.map(basket => basket.preferencesSatisfied));
    if (mode === 'cheapest' && cents(recommended.totalPriceIls) !== cheapestCents) fail('Cheapest mode did not recommend the lowest total.');
    if (mode === 'preferences-first' && recommended.preferencesSatisfied !== bestPreferences) fail('Preferences-first mode did not maximize satisfied preferences.');
  }

  return { passed: failures.length === 0, checkedBaskets: baskets.length + partialBaskets.length, checkedLines, failures, checkedAt: new Date() };
}

export function verifySplitChoice(split: SplitBasket, items: EngineItem[], products: Map<string, CatalogRecord>, budget: Budget | null): boolean {
  let passed = true;
  verifySplit(split, items, products, budget, () => { passed = false; });
  return passed;
}
