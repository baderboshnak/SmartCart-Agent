import type { ConstraintEvidence, EngineQuantity, PackageInterpretation, PackDeal, RequirementCheck, SellablePackage } from './engine-types.mjs';

export type BasketMode = 'cheapest' | 'preferences-first';

export interface BasketProductLine {
  productId: string;
  productName: string;
  productCode: string | null;
  packageCount: number;
  package: SellablePackage;
  originalPackage: Record<string, unknown> | null;
  packageInterpretation: PackageInterpretation;
  identityStatus: string;
  requirementChecks: RequirementCheck[];
  priceUpdatedAt: string | null;
  snapshotDate: string | null;
  linePriceIls: number;
  /** What the line would cost without today's sale, when a sale lowers it. */
  regularLinePriceIls?: number;
  /** The deal for several packs that the line price uses. */
  deal?: PackDeal;
  saleEndsAt?: string;
  /** One package (or one reference weight) today. */
  listedUnitPriceIls: number;
  preferencesMet: string[];
  /** Weighed produce: the catalog quantity that listedUnitPriceIls is for (for example 1 kg). */
  priceReference?: SellablePackage;
  /** Weighed produce asked for in pieces: the pieces and the typical weight of one. */
  estimatedFromUnits?: { units: number; gramsPerUnit: number };
}

export interface BasketItemLine {
  itemIndex: number;
  item: string;
  choiceGroup?: string;
  requestedQuantity: EngineQuantity;
  costCents: number;
  totalPriceIls: number;
  preferencesSatisfiedCount: number;
  preferencesSatisfied: string[];
  preferencesMissed: string[];
  packageCount: number;
  purchasedQuantity: { amount: number; unit: string };
  overbuy: { amount: number; unit: string } | null;
  /** The price depends on the weight the store measures. */
  estimatedWeight?: boolean;
  products: BasketProductLine[];
}

export interface Basket {
  storeKey: string;
  retailer: string;
  chainId: string;
  subChainId: string;
  storeId: string;
  totalPriceIls: number;
  preferencesSatisfied: number;
  preferencesPossible: number;
  packageCount: number;
  items: BasketItemLine[];
  status: string;
}

export interface MissingItem {
  itemIndex: number;
  product: string;
  choiceGroup?: string;
  reason: string | null;
}

export interface BasketResult {
  settings: {
    mode: BasketMode;
    budgetIls?: number;
    budgetExclusive?: boolean;
    [key: string]: unknown;
  };
  requestedItems: Array<{
    itemIndex: number;
    product: string;
    requirements: string[];
    preferences: string[];
    quantity: EngineQuantity;
    choiceGroup?: string;
    sourceText?: string;
    constraintEvidence?: ConstraintEvidence[];
  }>;
  storesCompared: number;
  completeStores: number;
  noCompleteBasket: boolean;
  cheapestCompleteBasket: Basket | null;
  preferencesFirstBasket: Basket | null;
  recommendedBasket: Basket | null;
  storeComparisons: Array<{ storeKey: string; retailer: string; storeId: string; cheapest: Basket; preferencesFirst: Basket }>;
  excludedStores: Array<{
    storeKey: string;
    retailer: string;
    missingItems: MissingItem[];
    reason?: string;
    lowestCompletePriceIls?: number;
    /** The items this store does have, or the whole list when it only costs more than the budget. */
    available?: { cheapest: Basket; preferencesFirst: Basket };
  }>;
  weightedEstimatesExcluded: Array<{
    itemIndex: number;
    product: string;
    storeKey: string;
    productName: string;
    estimatedPriceIls: number | null;
    status: string;
  }>;
  cheapestOverBudgetIls?: number;
  warning: string | null;
}

/** A basket split between stores: one single-store part per store used. */
export interface SplitBasket {
  mode: BasketMode;
  /** Every requested item (or one alternative per choice group) is in some store part. */
  complete: boolean;
  storeCount: number;
  totalPriceIls: number;
  preferencesSatisfied: number;
  preferencesPossible: number;
  packageCount: number;
  stores: Basket[];
  missingItems: MissingItem[];
  overBudget: boolean;
  note: string;
}

export function optimizeSplitBasket(
  itemFiles: unknown[],
  options?: { mode?: BasketMode; request?: unknown }
): SplitBasket;

export function optimizeBaskets(
  itemFiles: unknown[],
  /** storeKeys: compared stores to report even when they have none of the items. */
  options?: { mode?: BasketMode; request?: unknown; storeKeys?: readonly string[] }
): BasketResult;
