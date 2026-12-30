import type { Basket, BasketProductLine, SplitBasket } from '@engine/smartcart-basket-optimizer.mjs';
import { normalizeAmount } from '@engine/smartcart-package.mjs';
import { retailerLabel, storeDisplayName } from '@/lib/catalog/normalize';
import { wizStoreCartLinkKey } from '@/lib/checkout/wizstore-handoff';
import { retailerCartUrl, wizStoreRetailer } from '@/lib/checkout/wizstore-retailers';
import { BASKET_CHOICE_MODES, SPLIT_STORE_KEY, type BasketChoiceMode, type Budget, type Cart, type CartItem, type ItemDiagnostics, type Quantity, type QuantityUnit, type ShoppingMode } from '@/lib/shared/types';
import { availableSplit, isCalculationFresh, selectBasket, shownBaskets } from '@/lib/shopping/optimizer';
import { hasConfirmedBasketStock } from '@/lib/shopping/basket-stock';
import { formatQuantity, quantityEditorUnits } from '@/lib/shopping/quantity-units';

export type CartStatus = 'EMPTY' | 'NEEDS_CALCULATION' | 'COMPLETE' | 'NO_COMPLETE_BASKET' | 'VERIFICATION_FAILED';

export interface CartLineView {
  itemId: string;
  product: string;
  /** The store this line is bought in (differs between lines of a split basket). */
  storeKey: string;
  storeName: string;
  requestedLabel: string;
  purchasedLabel: string;
  overbuyLabel: string | null;
  totalPriceIls: number;
  preferencesSatisfied: string[];
  preferencesMissed: string[];
  products: Array<{
    productId: string;
    name: string;
    packageCount: number;
    isWeighted?: boolean;
    /** Number of individual items inside a counted sale package. */
    unitsPerPackage?: number;
    packageLabel: string;
    /** Weighed produce: what the listed unit price is for, for example "1 kg". */
    priceReferenceLabel?: string;
    unitPriceIls: number;
    linePriceIls: number;
    preferencesMet: string[];
    requirementChecks: Array<{ requirement: string; result: string; evidence: string }>;
  }>;
}

export type OnlineQuoteProduct = Pick<CartLineView['products'][number], 'productId' | 'name' | 'packageCount' | 'isWeighted'>;

export interface CartView {
  revision: number;
  /** An earlier cart exists to go back to. */
  canUndo: boolean;
  /** Recently removed products, newest first, that can be put back as they were, in the place they had. */
  removedItems: Array<{
    itemId: string; product: string; quantityLabel: string; removedAt: string; item: CartView['items'][number]; position?: number;
  }>;
  selectedStoreKey: string | null;
  itemsVersion: number;
  mode: ShoppingMode;
  budget: Budget | null;
  status: CartStatus;
  /** A null choice is unavailable in this store selection. Older split calculations may lack an estimate. */
  basketChoices: Partial<Record<BasketChoiceMode, { storeName: string; totalPriceIls: number } | null>> | null;
  items: Array<{
    id: string;
    product: string;
    quantity: Quantity;
    quantityLabel: string;
    quantityUnits?: QuantityUnit[];
    requirements: string[];
    preferences: string[];
    sourceText: string | null;
    alternativeGroup: string | null;
    origin: CartItem['origin'];
    /** The customer picked this exact product (a substitute); SmartCart can choose again. */
    picked: boolean;
    /** What the line asked for before the customer picked a product. */
    originalProduct: string | null;
    mealUses?: string[];
    servingGroup?: CartItem['servingGroup'];
    /** When the line was added (ms since epoch), so the cart can show the newest first. */
    addedAt: number;
  }>;
  basket: null | {
    /** A store key, or "split" when the list is bought in several stores. */
    storeKey: string;
    storeName: string;
    isSplit: boolean;
    totalPriceIls: number;
    preferencesSatisfied: number;
    preferencesPossible: number;
    packageCount: number;
    isRecommended: boolean;
    stockConfirmed?: boolean;
    /** One order per store: a single part, or one per store of a split basket. */
    parts: Array<{
      storeKey: string;
      storeName: string;
      retailer: string;
      totalPriceIls: number;
      itemCount: number;
      ramiLevyBasketUrl: string | null;
      canLoadKeshetBasket?: boolean;
      basketLink?: { available: boolean; editUrl: string; reviewList?: true; reviewStockAtRetailer?: true };
    }>;
    lines: CartLineView[];
  };
  /** Buying the list across several stores, when that is possible. */
  split: null | {
    totalPriceIls: number;
    storeNames: string[];
    storeKeys?: string[];
    isSelected: boolean;
    /** How much less than the cheapest single-store basket (null when no store has everything). */
    savingIls: number | null;
    preferencesSatisfied: number;
    preferencesPossible: number;
    lines: Array<{ itemId: string | null; product: string; storeName: string }>;
  };
  stores: Array<{
    storeKey: string;
    storeName: string;
    complete: boolean;
    onlineProducts?: OnlineQuoteProduct[];
    cheapestTotalIls: number | null;
    preferencesFirstTotalIls: number | null;
    preferencesFirstSatisfied: number | null;
    preferencesPossible: number | null;
    isRecommended: boolean;
    isSelected: boolean;
    missingItems: Array<{ itemId: string | null; product: string; reason: string }>;
    note: string | null;
  }>;
  missingItems: Array<{ itemId: string | null; product: string; reason: string }>;
  weightedEstimates: Array<{ itemId: string | null; product: string; storeName: string; productName: string; estimatedPriceIls: number | null }>;
  recipePlans: Array<{ id: string; dish: string; servings: number; servingsSource: string; moveIn?: true; ingredients: Array<{ name: string; quantityLabel: string; optional: boolean; inCart: boolean }> }>;
  diagnostics: ItemDiagnostics[];
  verification: { passed: boolean; failures: string[] } | null;
  catalog: { snapshotDates: string[]; priceUpdatedAtRange: { min: string | null; max: string | null } } | null;
  calculatedAt: string | null;
  selectedStoreUnavailable: boolean;
}

const storeNameOf = (storeKey: string) => {
  const [retailer = storeKey, , , storeId = ''] = storeKey.split(':');
  return storeDisplayName(retailer, storeId);
};

const splitName = (split: SplitBasket) => [...new Set(split.stores.map(store => retailerLabel(store.retailer)))].join(' + ');

function lineView(basket: Basket, itemIds: string[]): CartLineView[] {
  return basket.items.map(line => ({
    itemId: itemIds[line.itemIndex] ?? '',
    product: line.item,
    storeKey: basket.storeKey,
    storeName: storeNameOf(basket.storeKey),
    requestedLabel: formatQuantity(line.requestedQuantity),
    purchasedLabel: line.purchasedQuantity.unit === 'unspecified purchase'
      ? `${line.packageCount} package${line.packageCount === 1 ? '' : 's'}`
      : `${line.purchasedQuantity.amount} ${line.purchasedQuantity.unit}`,
    overbuyLabel: line.overbuy && line.overbuy.amount > 0 ? `+${line.overbuy.amount} ${line.overbuy.unit}` : null,
    totalPriceIls: line.totalPriceIls,
    preferencesSatisfied: line.preferencesSatisfied,
    preferencesMissed: line.preferencesMissed,
    products: line.products.map(product => {
      const size = normalizeAmount(product.package.quantity, product.package.unit);
      return {
        productId: product.productId,
        name: product.productName,
        packageCount: product.packageCount,
        isWeighted: product.package.isWeighted,
        ...(!product.package.isWeighted && size?.family === 'count' ? { unitsPerPackage: size.amountBase } : {}),
        packageLabel: `${product.package.quantity} ${product.package.unit}`,
        ...(product.priceReference ? { priceReferenceLabel: `${product.priceReference.quantity} ${product.priceReference.unit}` } : {}),
        unitPriceIls: product.listedUnitPriceIls,
        linePriceIls: product.linePriceIls,
        preferencesMet: product.preferencesMet,
        requirementChecks: product.requirementChecks.map(check => ({ requirement: check.requirement, result: check.result, evidence: check.evidence }))
      };
    })
  }));
}

function itemView(item: CartItem, products?: readonly BasketProductLine[]): CartView['items'][number] {
  return {
    id: item.id,
    product: item.product,
    quantity: item.quantity,
    quantityLabel: formatQuantity(item.quantity),
    quantityUnits: quantityEditorUnits(item, products),
    requirements: item.requirements,
    preferences: item.preferences,
    sourceText: item.sourceText ?? null,
    alternativeGroup: item.choiceGroup ?? null,
    origin: item.origin,
    picked: Boolean(item.catalogProductCode),
    ...(item.mealUses?.length ? { mealUses: item.mealUses } : {}),
    ...(item.servingGroup ? { servingGroup: item.servingGroup } : {}),
    originalProduct: item.catalogProductCode ? item.original?.product ?? null : null,
    addedAt: new Date(item.addedAt).getTime() || 0
  };
}

/** The customer-facing cart. Contains catalog data and calculations, never secrets. */
export function toCartView(cart: Cart): CartView {
  const fresh = isCalculationFresh(cart);
  const calculation = fresh ? cart.calculation : null;
  const itemIds = calculation?.itemIds ?? [];
  const selection = selectBasket(cart);
  const shown = shownBaskets(cart);
  const productsByItem = new Map(shown.parts.flatMap(part => part.items.map(line => [itemIds[line.itemIndex], line.products] as const)));
  const split = availableSplit(cart);
  const status: CartStatus = !cart.items.length ? 'EMPTY' : !calculation ? 'NEEDS_CALCULATION' :
    calculation.status === 'VERIFICATION_FAILED' ? 'VERIFICATION_FAILED' : shown.parts.length ? 'COMPLETE' : 'NO_COMPLETE_BASKET';
  const result = calculation?.result;
  const recommendedKey = result?.recommendedBasket?.storeKey ?? null;
  const itemName = (index: number) => cart.items.find(item => item.id === itemIds[index])?.product ?? result?.requestedItems[index]?.product ?? 'item';
  const basketChoices: CartView['basketChoices'] = status === 'COMPLETE' && calculation?.verification.passed ? {} : null;
  if (basketChoices && calculation) {
    const store = calculation.result.storeComparisons.find(entry => entry.storeKey === cart.selectedStoreKey);
    for (const mode of BASKET_CHOICE_MODES) {
      if (shown.split) {
        const choice = calculation.splitChoices?.[mode];
        if (choice) {
          basketChoices[mode] = { storeName: choice.storeKeys.map(storeNameOf).join(' + '), totalPriceIls: choice.totalPriceIls };
        } else if (choice === null) {
          basketChoices[mode] = null;
        } else if (mode === calculation.mode) {
          basketChoices[mode] = { storeName: splitName(shown.split), totalPriceIls: shown.split.totalPriceIls };
        }
      } else {
        const candidate = mode === 'cheapest'
          ? store?.cheapest ?? calculation.result.cheapestCompleteBasket
          : store?.preferencesFirst ?? calculation.result.preferencesFirstBasket;
        basketChoices[mode] = candidate ? { storeName: storeNameOf(candidate.storeKey), totalPriceIls: candidate.totalPriceIls } : null;
      }
    }
  }

  const complete = (result?.storeComparisons ?? []).map(store => ({
    storeKey: store.storeKey,
    storeName: storeNameOf(store.storeKey),
    complete: true,
    onlineProducts: store.cheapest.items.flatMap(line => line.products.map(product => ({
      productId: product.productId, name: product.productName, packageCount: product.packageCount, isWeighted: product.package.isWeighted
    }))),
    cheapestTotalIls: store.cheapest.totalPriceIls,
    preferencesFirstTotalIls: store.preferencesFirst.totalPriceIls,
    preferencesFirstSatisfied: store.preferencesFirst.preferencesSatisfied,
    preferencesPossible: store.preferencesFirst.preferencesPossible,
    isRecommended: store.storeKey === recommendedKey,
    isSelected: !shown.split && selection.basket?.storeKey === store.storeKey,
    missingItems: [],
    note: null
  }));
  const excluded = (result?.excludedStores ?? []).map(store => ({
    storeKey: store.storeKey,
    storeName: storeNameOf(store.storeKey),
    complete: false,
    cheapestTotalIls: null,
    preferencesFirstTotalIls: null,
    preferencesFirstSatisfied: null,
    preferencesPossible: null,
    isRecommended: false,
    isSelected: cart.selectedStoreKey === store.storeKey,
    missingItems: store.missingItems.map(missing => ({
      itemId: itemIds[missing.itemIndex] ?? null,
      product: itemName(missing.itemIndex),
      reason: missing.reason ?? 'Not available'
    })),
    note: store.reason ?? null
  }));

  // An item is missing everywhere when every compared store lacks it.
  const missingEverywhere = new Map<number, string>();
  if (result && !result.storeComparisons.length && result.excludedStores.length) {
    const counts = new Map<number, number>();
    for (const store of result.excludedStores) for (const missing of store.missingItems) counts.set(missing.itemIndex, (counts.get(missing.itemIndex) ?? 0) + 1);
    for (const [index, count] of counts) if (count === result.excludedStores.length) missingEverywhere.set(index, 'No exact store has a confirmed fixed-price package.');
  }
  for (const diagnostic of calculation?.itemDiagnostics ?? []) {
    const index = itemIds.indexOf(diagnostic.itemId);
    if (diagnostic.candidates === 0 && index !== -1) missingEverywhere.set(index, 'No catalog products matched the search.');
  }

  return {
    revision: cart.revision,
    canUndo: Boolean(cart.history?.length),
    removedItems: (cart.removedItems ?? []).slice().reverse().map(({ item, removedAt, position }) => ({
      itemId: item.id, product: item.product, quantityLabel: formatQuantity(item.quantity), removedAt: new Date(removedAt).toISOString(),
      item: itemView(item), ...(position === undefined ? {} : { position })
    })),
    selectedStoreKey: cart.selectedStoreKey,
    itemsVersion: cart.itemsVersion,
    mode: cart.mode,
    budget: cart.budget,
    status,
    basketChoices,
    items: cart.items.map(item => itemView(item, productsByItem.get(item.id))),
    basket: shown.parts.length ? {
      storeKey: shown.split ? SPLIT_STORE_KEY : shown.parts[0]!.storeKey,
      storeName: shown.split ? splitName(shown.split) : storeNameOf(shown.parts[0]!.storeKey),
      isSplit: Boolean(shown.split),
      totalPriceIls: shown.split?.totalPriceIls ?? shown.parts[0]!.totalPriceIls,
      preferencesSatisfied: shown.split?.preferencesSatisfied ?? shown.parts[0]!.preferencesSatisfied,
      preferencesPossible: shown.split?.preferencesPossible ?? shown.parts[0]!.preferencesPossible,
      packageCount: shown.split?.packageCount ?? shown.parts[0]!.packageCount,
      isRecommended: shown.isRecommended,
      stockConfirmed: shown.parts.every(part => hasConfirmedBasketStock(part, calculation)),
      parts: shown.parts.map(part => {
        const retailer = wizStoreRetailer(part.retailer);
        const editUrl = retailerCartUrl(part.retailer);
        const configured = Boolean(wizStoreCartLinkKey());
        const stockConfirmed = hasConfirmedBasketStock(part, calculation);
        const reviewStockAtRetailer = retailer?.reviewUnconfirmed && !stockConfirmed;
        const available = configured && Boolean(retailer &&
          (retailer.reviewList || retailer.replacesCart || reviewStockAtRetailer || stockConfirmed));
        return {
          storeKey: part.storeKey,
          storeName: storeNameOf(part.storeKey),
          retailer: part.retailer,
          totalPriceIls: part.totalPriceIls,
          itemCount: part.items.length,
          ramiLevyBasketUrl: null,
          ...(retailer && editUrl && { basketLink: { available, editUrl, reviewList: retailer.reviewList,
            ...(reviewStockAtRetailer && { reviewStockAtRetailer: true as const }) } }),
          ...(part.retailer === 'keshet_teamim' && { canLoadKeshetBasket: available })
        };
      }),
      lines: shown.parts.flatMap(part => lineView(part, itemIds)).sort((a, b) => itemIds.indexOf(a.itemId) - itemIds.indexOf(b.itemId))
    } : null,
    split: split ? {
      totalPriceIls: split.totalPriceIls,
      storeKeys: split.stores.map(store => store.storeKey),
      storeNames: split.stores.map(store => storeNameOf(store.storeKey)),
      isSelected: Boolean(shown.split),
      savingIls: result?.cheapestCompleteBasket
        ? Math.round((result.cheapestCompleteBasket.totalPriceIls - split.totalPriceIls) * 100) / 100
        : null,
      preferencesSatisfied: split.preferencesSatisfied,
      preferencesPossible: split.preferencesPossible,
      lines: split.stores.flatMap(store => store.items.map(line => ({
        itemId: itemIds[line.itemIndex] ?? null,
        product: line.item,
        storeName: storeNameOf(store.storeKey)
      })))
    } : null,
    stores: [...complete, ...excluded],
    missingItems: [...missingEverywhere].map(([index, reason]) => ({ itemId: itemIds[index] ?? null, product: itemName(index), reason })),
    weightedEstimates: (result?.weightedEstimatesExcluded ?? []).slice(0, 12).map(estimate => ({
      itemId: itemIds[estimate.itemIndex] ?? null,
      product: estimate.product,
      storeName: storeNameOf(estimate.storeKey),
      productName: estimate.productName,
      estimatedPriceIls: estimate.estimatedPriceIls
    })),
    recipePlans: cart.recipePlans.map(plan => ({
      id: plan.id,
      dish: plan.dish,
      servings: plan.servings,
      servingsSource: plan.servingsSource,
      ...(plan.moveIn ? { moveIn: true as const } : {}),
      ingredients: plan.ingredients.map(ingredient => {
        const item = ingredient.itemId ? cart.items.find(entry => entry.id === ingredient.itemId) : undefined;
        return {
          name: ingredient.name,
          quantityLabel: formatQuantity(plan.moveIn && item ? item.quantity : ingredient.quantity),
          optional: ingredient.optional,
          inCart: Boolean(item)
        };
      })
    })),
    diagnostics: calculation?.itemDiagnostics ?? [],
    verification: calculation ? { passed: calculation.verification.passed, failures: calculation.verification.failures.slice(0, 5) } : null,
    catalog: calculation?.catalog ?? null,
    calculatedAt: calculation?.calculatedAt ? new Date(calculation.calculatedAt).toISOString() : null,
    selectedStoreUnavailable: Boolean(cart.selectedStoreKey && fresh && !shown.split && !selection.selectedStoreAvailable)
  };
}

function basketForAgent(basket: Basket | null, itemIds: string[]) {
  if (!basket) return null;
  return {
    store: storeNameOf(basket.storeKey),
    storeKey: basket.storeKey,
    totalIls: basket.totalPriceIls,
    preferencesSatisfied: `${basket.preferencesSatisfied}/${basket.preferencesPossible}`,
    lines: basket.items.map(line => ({
      itemId: itemIds[line.itemIndex],
      item: line.item,
      requested: formatQuantity(line.requestedQuantity),
      purchased: `${line.purchasedQuantity.amount} ${line.purchasedQuantity.unit}`,
      overbuy: line.overbuy && line.overbuy.amount > 0 ? `${line.overbuy.amount} ${line.overbuy.unit}` : null,
      products: line.products.map(product => `${product.packageCount} × ${product.productName} (${product.package.quantity} ${product.package.unit}) = ₪${product.linePriceIls}`),
      totalIls: line.totalPriceIls,
      preferencesMet: line.preferencesSatisfied,
      preferencesMissed: line.preferencesMissed
    }))
  };
}

/** Compact, verified cart state for the agent. */
export function summarizeCartForAgent(cart: Cart) {
  const fresh = isCalculationFresh(cart);
  const calculation = fresh ? cart.calculation : null;
  const selection = selectBasket(cart);
  const shown = shownBaskets(cart);
  return {
    revision: cart.revision,
    selectedStore: cart.selectedStoreKey === SPLIT_STORE_KEY ? 'split between stores' : cart.selectedStoreKey ? storeNameOf(cart.selectedStoreKey) : null,
    mode: cart.mode,
    budget: cart.budget,
    items: cart.items.map(item => ({
      itemId: item.id,
      product: item.product,
      quantity: formatQuantity(item.quantity),
      requirements: item.requirements,
      preferences: item.preferences,
      ...(item.mealUses?.length ? { mealUses: item.mealUses } : {}),
      ...(item.servingGroup ? { servingGroup: item.servingGroup } : {}),
      ...(item.choiceGroup ? { alternativeGroup: item.choiceGroup } : {}),
      origin: item.origin.type === 'RECIPE' ? `recipe: ${item.origin.dish}` : 'direct request',
      ...(item.origin.type === 'RECIPE' ? { planId: item.origin.recipePlanId } : {})
    })),
    calculation: !cart.items.length ? 'EMPTY' : !calculation ? 'STALE_OR_MISSING: call optimizeBasket before quoting prices' : {
      status: calculation.status === 'VERIFICATION_FAILED' ? 'VERIFICATION_FAILED' : shown.parts.length ? 'COMPLETE' : 'NO_COMPLETE_BASKET',
      verificationPassed: calculation.verification.passed,
      stockConfirmed: shown.parts.length > 0 && shown.parts.every(part => hasConfirmedBasketStock(part, calculation)),
      ...(shown.split
        ? {
            shownBasket: {
              splitBetweenStores: true,
              totalIls: shown.split.totalPriceIls,
              orders: shown.split.stores.map(part => basketForAgent(part, calculation.itemIds))
            }
          }
        : { shownBasket: basketForAgent(selection.basket, calculation.itemIds) }),
      shownBasketIsRecommended: shown.isRecommended
    },
    recipePlans: cart.recipePlans.map(plan => ({ planId: plan.id, dish: plan.dish, servings: plan.servings, servingsSource: plan.servingsSource,
      ...(plan.meals?.length ? { meals: plan.meals } : {}), ...(plan.notes ? { notes: plan.notes } : {}),
      ...(plan.moveIn ? { moveIn: plan.moveIn } : {}) }))
  };
}

/** Verified calculation details for optimizeBasket, compareStores and explainRecommendation. */
export function summarizeCalculationForAgent(cart: Cart) {
  const calculation = isCalculationFresh(cart) ? cart.calculation : null;
  if (!calculation) return { status: cart.items.length ? 'STALE_OR_MISSING' : 'EMPTY' };
  const { result, itemIds } = calculation;
  const totals = (basket: Basket | null) => basket ? { store: storeNameOf(basket.storeKey), totalIls: basket.totalPriceIls, preferences: `${basket.preferencesSatisfied}/${basket.preferencesPossible}` } : null;
  return {
    status: calculation.status,
    mode: calculation.mode,
    verification: { passed: calculation.verification.passed, failures: calculation.verification.failures.slice(0, 3) },
    stockConfirmed: Boolean(result.recommendedBasket && hasConfirmedBasketStock(result.recommendedBasket, calculation)),
    recommended: basketForAgent(result.recommendedBasket, itemIds),
    alternatives: {
      cheapest: totals(result.cheapestCompleteBasket),
      preferencesFirst: totals(result.preferencesFirstBasket)
    },
    stores: [
      ...result.storeComparisons.map(store => ({
        store: storeNameOf(store.storeKey), storeKey: store.storeKey, complete: true,
        cheapestIls: store.cheapest.totalPriceIls,
        preferencesFirstIls: store.preferencesFirst.totalPriceIls,
        preferencesFirst: `${store.preferencesFirst.preferencesSatisfied}/${store.preferencesFirst.preferencesPossible}`
      })),
      ...result.excludedStores.map(store => ({
        store: storeNameOf(store.storeKey), storeKey: store.storeKey, complete: false,
        missing: store.missingItems.map(missing => `${missing.product}: ${missing.reason}`),
        ...(store.reason ? { reason: store.reason } : {})
      }))
    ],
    splitBetweenStores: calculation.split ? {
      complete: calculation.split.complete,
      totalIls: calculation.split.totalPriceIls,
      overBudget: calculation.split.overBudget,
      orders: calculation.split.stores.map(part => ({
        store: storeNameOf(part.storeKey), totalIls: part.totalPriceIls, items: part.items.map(line => line.item)
      })),
      ...(calculation.split.missingItems.length ? { missingEverywhere: calculation.split.missingItems.map(item => item.product) } : {}),
      howToChoose: 'Only when the customer agrees to shop in several stores: updateCart select_store with storeKey "split". Each store is a separate order.'
    } : null,
    weightedEstimatesExcluded: result.weightedEstimatesExcluded.length,
    items: calculation.itemDiagnostics.map(diagnostic => ({
      itemId: diagnostic.itemId,
      product: diagnostic.product,
      candidates: diagnostic.candidates,
      ...(diagnostic.truncated ? { truncatedFrom: diagnostic.totalMatched } : {}),
      matched: diagnostic.matched,
      uncertain: diagnostic.uncertain,
      rejected: diagnostic.rejected,
      ...(diagnostic.uncertainExamples.length ? { uncertainExamples: diagnostic.uncertainExamples } : {}),
      ...(diagnostic.matched ? {} : {
        notIdentified: 'SmartCart did not recognise this product in the price lists. This is not stock information.',
        ...(diagnostic.closestProducts?.length ? { closestProducts: diagnostic.closestProducts } : {})
      })
    })),
    ...(result.warning ? { warning: result.warning } : {}),
    note: 'Prices are catalog snapshots, not live stock, promotions, delivery fees or checkout totals.'
  };
}
