/**
 * SmartCart Step 5 – Complete Basket Optimizer (Node.js ESM; no API/dependencies)
 *
 * Usage:
 *   node smartcart-basket-optimizer.mjs shopping-options.json
 *   node smartcart-basket-optimizer.mjs --mode cheapest shopping-options-0.json shopping-options-1.json
 *   node smartcart-basket-optimizer.mjs --mode preferences-first --output basket-results.json shopping-options-0.json shopping-options-1.json
 *
 * Input: one Step-4 shopping-options.json file PER requested shopping item.
 * - No cross-store mixing, even between branches of the same chain.
 * - Only fixed-size packages are eligible for automatic recommendations.
 * - Weighted offers are reported as unverified estimates only.
 * - Preferences are SOFT, mandatory matching is handled by Step 3.
 * - Each requested item is filled with ONE product. Different SKUs are combined within an item
 *   and store only when no single product fits the requested quantity range.
 * - Prices are today's list prices with the running sales, not live availability or checkout offers.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countsPackages, normalizeAmount, normalizeRequestedQuantity } from './smartcart-package.mjs';
import { packsPrice, weighedPrice } from './smartcart-pack-price.mjs';
import { isLooseProduce } from './smartcart-produce-weights.mjs';
import { assertItemContext, createItemContext, exactStoreKey, hasConfirmedRequirements } from './smartcart-pipeline-context.mjs';

const MODES = ['cheapest', 'preferences-first'];
const DEFAULT_MODE = 'cheapest';
const MAX_STATES_PER_ITEM_STORE = 30000;
const MAX_PREFERENCES_PER_ITEM = 15;
const round = (n, digits = 3) => Number(n.toFixed(digits));
const toCents = value => Math.round(value * 100);
const money = cents => round(cents / 100, 2);

// Thousandths of the normalized base unit prevent binary float comparison errors.
function quantityTicks(quantity, unit) {
  const normalized = normalizeAmount(quantity, unit);
  return normalized && { ...normalized, ticks: Math.round(normalized.amountBase * 1000) };
}

function requestedTicks(quantity) {
  const normalized = normalizeRequestedQuantity(quantity);
  if (!normalized) return null;
  return {
    ...normalized,
    ticks: Math.round(normalized.amountBase * 1000),
    maxTicks: normalized.maxAmountBase === null ? null : Math.round(normalized.maxAmountBase * 1000)
  };
}

function norm(s) { return String(s ?? '').normalize('NFKC').toLocaleLowerCase().trim(); }
function satisfiedByMask(preferences, mask) { return preferences.filter((_, i) => mask & (1 << i)); }

function preferenceMask(option, preferences) {
  const have = new Set((Array.isArray(option.preferencesMet) ? option.preferencesMet : []).map(norm));
  return preferences.reduce((mask, pref, i) => mask | (have.has(norm(pref)) ? (1 << i) : 0), 0);
}

function compareStates(a, b) {
  return a.costCents - b.costCents || a.totalTicks - b.totalTicks || a.packages - b.packages ||
    a.key.localeCompare(b.key);
}

class MinHeap {
  constructor() { this.values = []; }
  push(node) {
    const a = this.values; a.push(node); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (compareStates(a[p], node) <= 0) break; a[i] = a[p]; i = p; }
    a[i] = node;
  }
  pop() {
    const a = this.values; if (!a.length) return null;
    const top = a[0], last = a.pop();
    if (!a.length) return top;
    let i = 0;
    while (true) {
      let child = i * 2 + 1; if (child >= a.length) break;
      if (child + 1 < a.length && compareStates(a[child + 1], a[child]) < 0) child++;
      if (compareStates(last, a[child]) <= 0) break;
      a[i] = a[child]; i = child;
    }
    a[i] = last; return top;
  }
  get length() { return this.values.length; }
}

function makePackagedProducts(file, store, target, preferences) {
  const products = [];
  for (const o of store.options ?? []) {
    if (!o || o.type !== 'PACKAGED' || (o.status !== 'CALCULATED_FIXED_PACKAGES' &&
        !(o.status === 'MIXED_PACKAGES_ONLY' && target?.maxTicks != null))) continue;
    if (o.package?.isWeighted === true) continue;
    if ((file.context || file.item.requirements?.length) && !hasConfirmedRequirements(o, file.item)) continue;
    if (typeof o.productId !== 'string' || !o.productId.trim()) continue;
    if (!Number.isFinite(o.listedPriceIls) || o.listedPriceIls <= 0) continue;
    const p = quantityTicks(o.package?.quantity, o.package?.unit);
    // "2 packs" or "3 units" of liter cartons counts whole sale packages: each package is one unit.
    const perPackage = Boolean(target && countsPackages(file.item.quantity?.unit, p, o.package?.isWeighted));
    if (!p || (target && !perPackage && p.family !== target.family)) continue;
    const ticks = perPackage ? 1000 : p.ticks;
    if (target?.maxTicks != null && ticks > target.maxTicks) continue;
    const product = {
      ...o, ticks, baseUnit: perPackage ? 'units' : p.base,
      costCents: toCents(o.listedPriceIls), mask: preferenceMask(o, preferences)
    };
    if (Number.isSafeInteger(product.costCents) && product.costCents > 0) products.push(product);
  }
  return products.sort((a,b) => a.costCents-b.costCents || a.productId.localeCompare(b.productId));
}

/** Same package size and same preferences: a more expensive SKU cannot improve a mix. Expects the cheapest first. */
function cheapestOfEachSize(products) {
  const unique = new Map();
  for (const product of products) {
    const key = `${product.ticks}|${product.mask}`;
    if (!unique.has(key)) unique.set(key, product);
  }
  return [...unique.values()];
}

/** What a sale changes in a line: its price without the sale, the deal for several packs, and when the sale ends. */
function saleFields(price, saleEndsAt) {
  if (price.cents >= price.regularCents) return {};
  const endsAt = price.deal ? price.deal.endsAt : saleEndsAt;
  return {
    regularLinePriceIls: money(price.regularCents),
    ...(price.deal ? { deal: price.deal } : {}),
    ...(endsAt ? { saleEndsAt: endsAt } : {})
  };
}

/**
 * Produce sold by the kilogram: one weighed line at the estimated weight for the requested amount.
 * The line is an estimate (the store weighs the real pieces) and is marked as one.
 */
function weighedVariants(file, store, target, preferences) {
  if (!target || !isLooseProduce(file.item)) return [];
  const variants = [];
  for (const o of store.options ?? []) {
    if (!o || o.type !== 'WEIGHTED' || o.status !== 'ESTIMATE_REQUIRES_QUANTITY_CONFIRMATION') continue;
    if ((file.context || file.item.requirements?.length) && !hasConfirmedRequirements(o, file.item)) continue;
    if (typeof o.productId !== 'string' || !o.productId.trim()) continue;
    if (!Number.isFinite(o.listedPriceIls) || o.listedPriceIls <= 0) continue;
    const bought = o.quantityToPurchase;
    const costCents = Number.isFinite(o.totalPriceIls) ? toCents(o.totalPriceIls) : NaN;
    if (!Number.isSafeInteger(costCents) || costCents <= 0 || !bought || !(bought.normalizedAmount > 0)) continue;
    const mask = preferenceMask(o, preferences);
    const satisfied = satisfiedByMask(preferences, mask);
    const reference = quantityTicks(o.package?.quantity, o.package?.unit);
    const sale = reference ? saleFields(weighedPrice(o, reference.ticks, Math.round(bought.normalizedAmount * 1000)), o.saleEndsAt) : {};
    variants.push({
      costCents,
      totalPriceIls: money(costCents),
      preferencesSatisfiedCount: satisfied.length,
      preferencesSatisfied: satisfied,
      preferencesMissed: preferences.filter(x => !satisfied.includes(x)),
      packageCount: 1,
      purchasedQuantity: { amount: bought.normalizedAmount, unit: bought.normalizedUnit },
      overbuy: { amount: 0, unit: bought.normalizedUnit },
      estimatedWeight: true,
      products: [{
        productId: o.productId, productName: o.productName, productCode: o.productCode,
        packageCount: 1,
        package: { quantity: bought.normalizedAmount, unit: bought.normalizedUnit, isWeighted: true },
        priceReference: o.package,
        ...(o.estimatedFromUnits ? { estimatedFromUnits: o.estimatedFromUnits } : {}),
        originalPackage: o.originalPackage,
        packageInterpretation: o.packageInterpretation,
        identityStatus: o.identityStatus,
        requirementChecks: o.requirementChecks,
        priceUpdatedAt: o.priceUpdatedAt,
        snapshotDate: o.snapshotDate,
        linePriceIls: money(costCents),
        ...sale,
        listedUnitPriceIls: o.listedPriceIls,
        preferencesMet: o.preferencesMet ?? []
      }]
    });
  }
  return variants;
}

function optionFromPurchases(purchases, totalTicks, mask, requested, preferences) {
  const lines = purchases.map(({ p, count }) => ({ p, count, price: packsPrice(p, p.deals, count) }));
  const costCents = lines.reduce((sum, { price }) => sum + price.cents, 0);
  const packages = lines.map(({p,count,price}) => ({
    productId: p.productId, productName:p.productName, productCode:p.productCode,
    packageCount:count,
    package: p.package,
    originalPackage: p.originalPackage,
    packageInterpretation: p.packageInterpretation,
    identityStatus: p.identityStatus,
    requirementChecks: p.requirementChecks,
    priceUpdatedAt: p.priceUpdatedAt,
    snapshotDate: p.snapshotDate,
    linePriceIls: money(price.cents),
    ...saleFields(price, p.saleEndsAt),
    listedUnitPriceIls:money(p.costCents),
    preferencesMet: p.preferencesMet ?? []
  }));
  const satisfied = satisfiedByMask(preferences, mask);
  return {
    costCents,
    totalPriceIls: money(costCents),
    preferencesSatisfiedCount: satisfied.length,
    preferencesSatisfied: satisfied,
    preferencesMissed: preferences.filter(x => !satisfied.includes(x)),
    packageCount: lines.reduce((n,r) => n+r.count,0),
    purchasedQuantity: requested ? {amount:round(totalTicks/1000,3),unit:requested.base} : {amount:1,unit:'unspecified purchase'},
    overbuy: requested ? {
      amount: round(Math.max(0, totalTicks - (requested.maxTicks ?? requested.ticks)) / 1000, 3),
      unit: requested.base
    } : null,
    products:packages
  };
}

/**
 * Find the cheapest fixed-package plan for each possible satisfied-preference count: one product
 * where any single product fits the requested quantity, otherwise a mix of products.
 */
function optimizeItemStore(file, store) {
  const item = file.item;
  const preferences = Array.isArray(item.preferences) ? [...new Set(item.preferences.filter(x => typeof x==='string' && x.trim()))] : [];
  if (preferences.length > MAX_PREFERENCES_PER_ITEM) {
    throw new Error(`Item ${item.product} has >${MAX_PREFERENCES_PER_ITEM} preferences; cannot optimize safely.`);
  }
  const q = item.quantity ?? {};
  const unspecified = q.amount === 0 && q.maxAmount === undefined && ['unspecified',''].includes(norm(q.unit));
  const target = unspecified ? null : requestedTicks(q);
  if (!unspecified && !target) throw new Error(`Unsupported requested quantity for ${item.product}: ${JSON.stringify(q)}`);
  const products = makePackagedProducts(file,store,target,preferences);
  const bestByScore = new Map();

  function offer(a) {
    const old = bestByScore.get(a.preferencesSatisfiedCount);
    if (!old || a.costCents < old.costCents ||
        (a.costCents === old.costCents && a.purchasedQuantity.amount < old.purchasedQuantity.amount) ||
        (a.costCents === old.costCents && a.purchasedQuantity.amount === old.purchasedQuantity.amount &&
          a.packageCount < old.packageCount)) {
      bestByScore.set(a.preferencesSatisfiedCount, a);
    }
  }
  // Loose fruit and vegetables can be bought weighed or packed: both compete on price, so
  // "1 kg potatoes" is not forced into a pricier bag and "3 tomatoes" is not three packs.
  // Other weighed goods never enter a basket (weighedVariants returns nothing for them).
  for (const option of weighedVariants(file,store,target,preferences)) offer(option);
  if (!products.length) {
    return bestByScore.size
      ? { variants:[...bestByScore.values()].sort((a,b)=>a.costCents-b.costCents),reason:null }
      : { variants:[],reason:'No qualifying fixed-price packages in this store' };
  }
  if (!target) {
    for (const p of products) offer(optionFromPurchases([{ p, count: 1 }], p.ticks, p.mask, null, preferences));
    return {variants:[...bestByScore.values()].sort((a,b)=>a.costCents-b.costCents),reason:null};
  }

  // One product per item, even when mixing two products would be cheaper: customers read a second
  // product in the store cart as a mistake.
  let overflowed = false;
  for (const p of products) {
    const count = Math.ceil(target.ticks / p.ticks);
    const totalTicks = count * p.ticks;
    if (target.maxTicks !== null && totalTicks > target.maxTicks) continue;
    if (!Number.isSafeInteger(totalTicks) || !Number.isSafeInteger(packsPrice(p, p.deals, count).regularCents)) {
      overflowed = true;
      continue;
    }
    offer(optionFromPurchases([{ p, count }], totalTicks, p.mask, target, preferences));
  }
  if (bestByScore.size) {
    return {variants:[...bestByScore.values()].sort((a,b)=>a.costCents-b.costCents),reason:null};
  }

  // No single product fits the range, so combine products.
  // Unbounded shortest path on (quantity capped to target, satisfied-preferences mask).
  // Cap to target because purchasing more than requested never improves an option.
  // The search counts one-pack prices; the plans it finds are priced with every sale.
  const mixed = cheapestOfEachSize(products);
  const initialMask = (1 << preferences.length) - 1;
  const first = { key:`0|${initialMask}`,sum:0,mask:initialMask,totalTicks:0,
    costCents:0,packages:0,counts:new Array(mixed.length).fill(0) };
  const heap = new MinHeap(); heap.push(first);
  const best = new Map([[first.key, first]]);
  while (heap.length) {
    const current = heap.pop();
    if (best.get(current.key) !== current) continue;
    if (current.sum >= target.ticks) {
      const purchases = current.counts.flatMap((count, index) => count ? [{ p: mixed[index], count }] : []);
      offer(optionFromPurchases(purchases, current.totalTicks, current.mask, target, preferences));
      continue;
    }
    for (let i=0;i<mixed.length;i++) {
      const p = mixed[i];
      const totalTicks = current.totalTicks + p.ticks;
      if (target.maxTicks !== null && totalTicks > target.maxTicks) continue;
      const costCents = current.costCents + p.costCents;
      if (!Number.isSafeInteger(totalTicks) || !Number.isSafeInteger(costCents)) {
        overflowed = true;
        continue;
      }
      const sum = Math.min(target.ticks, totalTicks);
      const mask = current.mask & p.mask;
      const key = `${sum}|${mask}`;
      const next = {
        key,sum,mask,totalTicks,
        costCents,packages:current.packages+1,
        counts:null
      };
      const old = best.get(key);
      if (old && compareStates(old,next) <= 0) continue;
      next.counts = current.counts.slice(); next.counts[i]++;
      best.set(key,next); heap.push(next);
      if (best.size > MAX_STATES_PER_ITEM_STORE) {
        throw new Error(`Too many package combinations for ${item.product} in ${store.storeKey}. ` +
          'Reduce quantities or add a more efficient package optimizer; no unsafe approximation saved.');
      }
    }
  }
  return {
    variants: [...bestByScore.values()].sort((a, b) => a.costCents - b.costCents),
    reason: bestByScore.size ? null : overflowed
      ? 'No fixed-package combination can be priced within safe integer limits'
      : 'No fixed-package combination meets the requested quantity range'
  };
}

function groupItems(itemFiles) {
  const groups = new Map();
  for (const [itemIndex, file] of itemFiles.entries()) {
    const choice = file.item.choiceGroup;
    const key = choice === undefined ? itemIndex : choice;
    const group = groups.get(key) ?? [];
    if (choice !== undefined &&
        (choice !== `choice-${group[0]?.itemIndex ?? itemIndex}` ||
          (group.length && group.at(-1).itemIndex !== itemIndex - 1))) {
      throw new Error(`Invalid or nonconsecutive shopping choice group at item ${itemIndex}.`);
    }
    group.push({ file, itemIndex });
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    if (typeof key === 'string' && group.length < 2) {
      throw new Error(`Shopping choice group ${key} requires at least two alternatives.`);
    }
  }
  return [...groups.values()];
}

function combineStore(store, itemOffers) {
  // DP across items: keep the cheapest basket for each total number of soft preferences met.
  let totals = new Map([[0,{score:0,costCents:0,lines:[],packageCount:0,preferencesPossible:0}]]);
  for (const variants of itemOffers) {
    const newTotals = new Map();
    for (const current of totals.values()) for (const option of variants) {
      const score = current.score + option.preferencesSatisfiedCount;
      const costCents = current.costCents + option.costCents;
      if (!Number.isSafeInteger(costCents)) continue;
      const plan = {
        score,
        costCents,
        packageCount:current.packageCount+option.packageCount,
        preferencesPossible: current.preferencesPossible + option.preferencesSatisfied.length + option.preferencesMissed.length,
        lines:[...current.lines, option]
      };
      const old = newTotals.get(score);
      if (!old || plan.costCents<old.costCents ||
          (plan.costCents===old.costCents && plan.packageCount<old.packageCount)) newTotals.set(score,plan);
    }
    totals = newTotals;
  }
  return [...totals.values()].map(b => ({
    storeKey:store.storeKey,retailer:store.retailer,chainId:store.chainId,
    subChainId:store.subChainId,storeId:store.storeId,
    totalPriceIls:money(b.costCents),costCents:b.costCents,
    preferencesSatisfied:b.score,
    preferencesPossible:b.preferencesPossible,
    packageCount:b.packageCount,items:b.lines,
    status:'CALCULATED_FIXED_PACKAGES_NOT_LIVE_AVAILABILITY'
  }));
}

function storeGroupOffers(group, available) {
  const variants = [];
  const failures = [];
  for (const { file, itemIndex } of group) {
    const { item } = file;
    const store = available[itemIndex];
    const offer = store ? optimizeItemStore(file, store)
      : { variants: [], reason: 'No matching products from this store' };
    for (const option of offer.variants) {
      variants.push({
        itemIndex,
        item: item.product,
        ...(item.choiceGroup !== undefined ? { choiceGroup: item.choiceGroup } : {}),
        requestedQuantity: item.quantity,
        ...option
      });
    }
    if (!offer.variants.length) {
      failures.push({
        itemIndex,
        product: item.product,
        ...(item.choiceGroup !== undefined ? { choiceGroup: item.choiceGroup } : {}),
        reason: offer.reason
      });
    }
  }
  return { variants, failures };
}

function byCheapest(a,b) {
  return a.costCents-b.costCents || b.preferencesSatisfied-a.preferencesSatisfied ||
    a.packageCount-b.packageCount || a.storeKey.localeCompare(b.storeKey);
}
function byPreferences(a,b) {
  return b.preferencesSatisfied-a.preferencesSatisfied || a.costCents-b.costCents ||
    a.packageCount-b.packageCount || a.storeKey.localeCompare(b.storeKey);
}
function summaryBasket(basket) {
  if (!basket) return null;
  const {costCents,...rest} = basket;
  return rest;
}

function orderedItemFiles(files, request) {
  if (!files.some(file => file.context !== undefined)) {
    if (request) throw new Error('Regenerate shopping-options files to verify them against the shopping request.');
    return files;
  }
  const { requestFingerprint, itemCount, budgetIls, budgetExclusive } = files[0].context ?? {};
  const byIndex = new Map();
  for (const file of files) {
    assertItemContext(file.context, file.item);
    const context = file.context;
    const index = context.itemIndex;
    if (requestFingerprint !== context.requestFingerprint || itemCount !== context.itemCount) {
      throw new Error('Shopping-options files belong to different shopping requests.');
    }
    if (budgetIls !== context.budgetIls || budgetExclusive !== context.budgetExclusive) {
      throw new Error('Shopping-options files disagree on the shopping budget.');
    }
    if (request) {
      const expected = createItemContext(request, index);
      if (expected.requestFingerprint !== requestFingerprint || expected.itemCount !== itemCount) {
        throw new Error('Shopping-options files belong to a different shopping request.');
      }
      if (expected.itemFingerprint !== context.itemFingerprint) {
        throw new Error(`Shopping-options file does not match the request item at index ${index}.`);
      }
      if (expected.budgetIls !== context.budgetIls || expected.budgetExclusive !== context.budgetExclusive) {
        throw new Error('Shopping-options budget does not match the shopping request.');
      }
    }
    if (byIndex.has(index)) throw new Error(`Duplicate shopping-options file for item ${index}.`);
    byIndex.set(index, file);
    const storeKeys = new Set();
    for (const store of file.stores) {
      const key = exactStoreKey(store);
      if (!key || key !== store.storeKey || storeKeys.has(key) || !Array.isArray(store.options) ||
          store.options.some(option => exactStoreKey(option) !== key || option.storeKey !== key)) {
        throw new Error(`Invalid or inconsistent store identity in shopping-options for item ${index}.`);
      }
      storeKeys.add(key);
    }
  }
  if (byIndex.size !== itemCount) {
    throw new Error(`Expected options for all ${itemCount} shopping items. Received ${byIndex.size}.`);
  }
  return [...byIndex.values()].sort((a, b) => a.context.itemIndex - b.context.itemIndex);
}

/** The best basket of one store for each way of choosing. */
function choicesOf(variants) {
  return { cheapest: summaryBasket([...variants].sort(byCheapest)[0]), preferencesFirst: summaryBasket([...variants].sort(byPreferences)[0]) };
}

/**
 * Accept Step-4 outputs as an ordered array (one file per requested item).
 * Default cheapest: the lowest complete fixed-package basket; fulfilled preferences only
 * break price ties. preferences-first maximizes fulfilled preferences, then minimizes price.
 * storeKeys names stores that must be reported even when they have none of the items.
 */
export function optimizeBaskets(itemFiles, {mode=DEFAULT_MODE,request,storeKeys:comparedKeys=[]}={}) {
  if (!Array.isArray(itemFiles) || !itemFiles.length ||
      itemFiles.some(f => !f || !f.item || !Array.isArray(f.stores))) {
    throw new Error('Provide at least one valid Step-4 shopping-options.json file, one per item.');
  }
  if (!MODES.includes(mode)) throw new Error('Mode must be cheapest or preferences-first.');
  itemFiles = orderedItemFiles(itemFiles, request);
  const groups = groupItems(itemFiles);
  const { budgetIls, budgetExclusive } = itemFiles[0].context ?? {};
  const budgetCents = budgetIls === undefined ? null : toCents(budgetIls) - Number(budgetExclusive === true);
  const storeKeys = [...new Set([...comparedKeys, ...itemFiles.flatMap(f => f.stores.map(s => s.storeKey))])].sort();
  const completeVariants = [], excludedStores = [], storeSummaries = [];
  let cheapestOverBudgetCents = null;
  for (const storeKey of storeKeys) {
    const available = itemFiles.map(f=>(f.stores??[]).find(s => s.storeKey===storeKey));
    const firstStore = available.find(Boolean);
    const groupOffers = groups.map(group => storeGroupOffers(group, available));
    const missingItems = groupOffers.flatMap(group => group.variants.length ? [] : group.failures);
    if (missingItems.length) {
      // What the store does have stays comparable with the other stores, product by product.
      const sold = groupOffers.filter(group => group.variants.length);
      const partial = sold.length ? combineStore(firstStore, sold.map(group => group.variants)) : [];
      excludedStores.push({
        storeKey, retailer: firstStore?.retailer ?? storeKey.split(':')[0], missingItems,
        ...(partial.length ? { available: choicesOf(partial) } : {})
      });
      continue;
    }
    const allVariants = combineStore(firstStore, groupOffers.map(group => group.variants));
    if (!allVariants.length) {
      excludedStores.push({
        storeKey, retailer: firstStore.retailer, missingItems: [],
        reason: 'The complete basket price exceeds safe integer limits.'
      });
      continue;
    }
    const variants = budgetCents === null ? allVariants : allVariants.filter(basket => basket.costCents <= budgetCents);
    if (!variants.length) {
      const lowestCost = allVariants.reduce((least, basket) => Math.min(least, basket.costCents), Infinity);
      cheapestOverBudgetCents = Math.min(cheapestOverBudgetCents ?? Infinity, lowestCost);
      excludedStores.push({
        storeKey, retailer: firstStore.retailer, missingItems: [],
        reason: 'The cheapest confirmed complete basket exceeds the shopping budget.',
        lowestCompletePriceIls: money(lowestCost),
        available: choicesOf(allVariants)
      });
      continue;
    }
    completeVariants.push(...variants);
    storeSummaries.push({storeKey,retailer:variants[0].retailer,storeId:variants[0].storeId,...choicesOf(variants)});
  }
  const cheapest = [...completeVariants].sort(byCheapest)[0]??null;
  const preferencesFirst = [...completeVariants].sort(byPreferences)[0]??null;
  const chosen = mode === 'cheapest' ? cheapest : preferencesFirst;
  // Loose produce is priced as an estimated weighed line; other weighed goods stay out of baskets.
  const weightedEstimatesExcluded = itemFiles.flatMap((f,i) => isLooseProduce(f.item) ? [] : f.stores.flatMap(s => s.options
    .filter(o => o.type === 'WEIGHTED')
    .map(o => ({itemIndex:i,product:f.item.product,storeKey:s.storeKey,
      productName:o.productName,estimatedPriceIls:o.totalPriceIls,
      status:'ESTIMATE_REQUIRES_QUANTITY_CONFIRMATION'}))));
  return {
    settings:{mode,
      pricingField:'pricing.listedPriceIls',weightedAutomaticallyPurchasable:false,looseProducePricing:'estimated weight',
      ...(budgetIls === undefined ? {} : { budgetIls, budgetExclusive: budgetExclusive === true }),
      note:'All complete baskets are restricted to one exact store. Prices are list prices with the sales open to everybody, not live availability, club offers, delivery fees or checkout.'},
    requestedItems:itemFiles.map((f,i)=>({itemIndex:i,product:f.item.product,
      requirements:f.item.requirements??[],preferences:f.item.preferences??[],quantity:f.item.quantity,
      ...(f.item.choiceGroup !== undefined ? { choiceGroup: f.item.choiceGroup } : {}),
      sourceText:f.item.sourceText,constraintEvidence:f.item.constraintEvidence})),
    storesCompared:storeKeys.length,completeStores:storeSummaries.length,
    noCompleteBasket:!cheapest,
    cheapestCompleteBasket:summaryBasket(cheapest),
    preferencesFirstBasket:summaryBasket(preferencesFirst),
    recommendedBasket:summaryBasket(chosen),
    storeComparisons:storeSummaries,
    excludedStores,
    weightedEstimatesExcluded,
    ...(cheapestOverBudgetCents === null ? {} : { cheapestOverBudgetIls: money(cheapestOverBudgetCents) }),
    warning: cheapest ? null : cheapestOverBudgetCents !== null
      ? 'No confirmed complete basket fits the shopping budget.'
      : 'No exact store provides confirmed fixed-package options for every requested item; SmartCart must not silently combine stores or use uncertain products.'
  };
}

function bySplitCheapest(a, b) {
  return a.line.costCents - b.line.costCents || b.line.preferencesSatisfiedCount - a.line.preferencesSatisfiedCount ||
    a.line.packageCount - b.line.packageCount || a.storeKey.localeCompare(b.storeKey) || a.line.itemIndex - b.line.itemIndex;
}
function bySplitPreferences(a, b) {
  return b.line.preferencesSatisfiedCount - a.line.preferencesSatisfiedCount || bySplitCheapest(a, b);
}

/**
 * Multi-store basket, used only when the customer chooses to split the shopping between stores:
 * every requested item (or one alternative of a choice group) is bought in the store that serves it
 * best for the mode. Each store's part has the same shape as a single-store basket. The same
 * fixed-package, confirmed-requirement rules apply; nothing uncertain or weighted is used.
 */
export function optimizeSplitBasket(itemFiles, {mode=DEFAULT_MODE,request}={}) {
  if (!Array.isArray(itemFiles) || !itemFiles.length ||
      itemFiles.some(f => !f || !f.item || !Array.isArray(f.stores))) {
    throw new Error('Provide at least one valid Step-4 shopping-options.json file, one per item.');
  }
  if (!MODES.includes(mode)) throw new Error('Mode must be cheapest or preferences-first.');
  itemFiles = orderedItemFiles(itemFiles, request);
  const groups = groupItems(itemFiles);
  const { budgetIls, budgetExclusive } = itemFiles[0].context ?? {};
  const budgetCents = budgetIls === undefined ? null : toCents(budgetIls) - Number(budgetExclusive === true);
  const storeKeys = [...new Set(itemFiles.flatMap(f => f.stores.map(s => s.storeKey)))].sort();
  const storeInfo = new Map();
  const availableByStore = new Map(storeKeys.map(storeKey => {
    const available = itemFiles.map(f => (f.stores ?? []).find(s => s.storeKey === storeKey));
    storeInfo.set(storeKey, available.find(Boolean));
    return [storeKey, available];
  }));

  const chosen = [];
  const missingItems = [];
  for (const group of groups) {
    const offers = [];
    for (const storeKey of storeKeys) {
      for (const line of storeGroupOffers(group, availableByStore.get(storeKey)).variants) offers.push({ storeKey, line });
    }
    if (!offers.length) {
      for (const { file, itemIndex } of group) {
        missingItems.push({
          itemIndex, product: file.item.product,
          ...(file.item.choiceGroup !== undefined ? { choiceGroup: file.item.choiceGroup } : {}),
          reason: 'No compared store has a confirmed fixed-price package'
        });
      }
      continue;
    }
    chosen.push(offers.sort(mode === 'cheapest' ? bySplitCheapest : bySplitPreferences)[0]);
  }

  const stores = storeKeys.filter(storeKey => chosen.some(entry => entry.storeKey === storeKey)).map(storeKey => {
    const lines = chosen.filter(entry => entry.storeKey === storeKey).map(entry => entry.line).sort((a, b) => a.itemIndex - b.itemIndex);
    const store = storeInfo.get(storeKey);
    const costCents = lines.reduce((sum, line) => sum + line.costCents, 0);
    return {
      storeKey, retailer: store.retailer, chainId: store.chainId, subChainId: store.subChainId, storeId: store.storeId,
      totalPriceIls: money(costCents),
      preferencesSatisfied: lines.reduce((sum, line) => sum + line.preferencesSatisfiedCount, 0),
      preferencesPossible: lines.reduce((sum, line) => sum + line.preferencesSatisfied.length + line.preferencesMissed.length, 0),
      packageCount: lines.reduce((sum, line) => sum + line.packageCount, 0),
      items: lines,
      status: 'CALCULATED_FIXED_PACKAGES_NOT_LIVE_AVAILABILITY'
    };
  });
  const totalCents = chosen.reduce((sum, entry) => sum + entry.line.costCents, 0);
  return {
    mode,
    complete: missingItems.length === 0,
    storeCount: stores.length,
    totalPriceIls: money(totalCents),
    preferencesSatisfied: stores.reduce((sum, store) => sum + store.preferencesSatisfied, 0),
    preferencesPossible: stores.reduce((sum, store) => sum + store.preferencesPossible, 0),
    packageCount: stores.reduce((sum, store) => sum + store.packageCount, 0),
    stores,
    missingItems,
    overBudget: budgetCents !== null && totalCents > budgetCents,
    note: 'Each store part is a separate order. Prices are list prices with the sales open to everybody, not live availability, club offers, delivery fees or checkout.'
  };
}

function usage() {
  return `Usage:\n  node smartcart-basket-optimizer.mjs [--mode cheapest|preferences-first] [--request shopping-request.json] [--output basket-results.json] shopping-options-0.json [shopping-options-1.json ...]\n\nDefault mode: ${DEFAULT_MODE}.`;
}
async function main() {
  const args=process.argv.slice(2), inputs=[];
  let mode=DEFAULT_MODE,output='basket-results.json',requestPath;
  for (let i=0;i<args.length;i++) {
    const arg=args[i];
    if (arg==='--mode') mode=args[++i];
    else if (arg==='--output') output=args[++i];
    else if (arg==='--request') {
      requestPath = args[++i];
      if (!requestPath || requestPath.startsWith('--')) throw new Error(usage());
    }
    else if (arg==='--help'||arg==='-h') {console.log(usage());return;}
    else if (arg.startsWith('--')) throw new Error('Unknown option: '+arg+'\n'+usage());
    else inputs.push(arg);
  }
  if (!inputs.length || !output || !mode) throw new Error(usage());
  const files=[];
  for (const path of inputs) files.push(JSON.parse(await readFile(resolve(/*turbopackIgnore: true*/ path),'utf8')));
  if (files.some(file => !file?.context)) {
    throw new Error('Shopping-options files lack request context. Regenerate them through search, match and quantity.');
  }
  const request = requestPath ? JSON.parse(await readFile(resolve(/*turbopackIgnore: true*/ requestPath), 'utf8')) : undefined;
  const result=optimizeBaskets(files,{mode,request});
  await writeFile(resolve(/*turbopackIgnore: true*/ output),JSON.stringify(result,null,2)+'\n','utf8');
  console.log(`Saved ${resolve(/*turbopackIgnore: true*/ output)} | ${result.completeStores} complete store(s) of ${result.storesCompared} checked.`);
  if (result.recommendedBasket) {
    const b=result.recommendedBasket;
    console.log(`Recommended (${mode}): ${b.retailer} / ${b.storeId} — ₪${b.totalPriceIls} | preferences ${b.preferencesSatisfied}/${b.preferencesPossible}`);
    console.log(`Cheapest complete fixed-package basket: ₪${result.cheapestCompleteBasket.totalPriceIls}.`);
    for (const item of b.items) console.log(`  ${item.item}: ${item.products.map(p=>`${p.packageCount}× ${p.productName}`).join(' + ')} — ₪${item.totalPriceIls}`);
  } else console.log('No complete fixed-package basket available. See excludedStores in JSON.');
  if (result.weightedEstimatesExcluded.length) console.log(`Note: ${result.weightedEstimatesExcluded.length} weighted offers excluded (unverified).`);
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
}
