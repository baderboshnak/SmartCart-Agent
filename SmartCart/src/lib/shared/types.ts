import type { ConstraintEvidence, EngineQuantity } from '@engine/engine-types.mjs';
import type { BasketMode, BasketResult, SplitBasket } from '@engine/smartcart-basket-optimizer.mjs';
import type { Language } from '@/lib/i18n/language';
import type { MoveInState } from '@/lib/shared/move-in';
import type { ReceiptReview } from '@/lib/shared/receipt';

export type { CatalogRecord, ConstraintEvidence, EngineItem, RequirementCheck } from '@engine/engine-types.mjs';

export type ShoppingMode = BasketMode;
export const BASKET_CHOICE_MODES = ['cheapest', 'preferences-first'] as const satisfies readonly ShoppingMode[];
export type BasketChoiceMode = (typeof BASKET_CHOICE_MODES)[number];
export const DEFAULT_SHOPPING_MODE: ShoppingMode = 'cheapest';
/** Stored carts can still hold the removed "balanced" mode; they use the default instead. */
export const supportedMode = (mode: string): ShoppingMode => BASKET_CHOICE_MODES.find(known => known === mode) ?? DEFAULT_SHOPPING_MODE;
/** selectedStoreKey value for the basket split between stores. */
export const SPLIT_STORE_KEY = 'split';

export const QUANTITY_UNITS = ['l', 'ml', 'kg', 'g', 'units', 'unspecified', 'bottle', 'can', 'carton', 'loaf', 'bag', 'roll', 'capsule', 'pack'] as const;
export type QuantityUnit = (typeof QUANTITY_UNITS)[number];
export type Quantity = EngineQuantity;

export type ItemOrigin =
  | { type: 'DIRECT'; messageId?: string }
  | { type: 'RECIPE'; recipePlanId: string; dish: string; moveIn?: true };

/** A requested shopping line stored in the cart. MongoDB is the source of truth. */
export interface CartItem {
  /** Exact offers the shopper reported unavailable at this retailer branch. */
  unavailableProductIds?: string[];
  id: string;
  product: string;
  catalogProductCode?: string;
  searchTerms: string[];
  requirements: string[];
  preferences: string[];
  constraintEvidence: ConstraintEvidence[];
  quantity: Quantity;
  /** Meals that share this requested ingredient in a combined menu. */
  mealUses?: string[];
  servingGroup?: 'sharedBase' | 'separateTopping';
  sourceText?: string;
  /** What the line asked for before the customer picked a specific product (restored on "let SmartCart choose"). */
  original?: { product: string; requirements: string[]; preferences: string[]; constraintEvidence: ConstraintEvidence[] };
  /** Items sharing a group are alternatives; the basket buys exactly one of them. */
  choiceGroup?: string;
  origin: ItemOrigin;
  addedAt: Date;
}

export interface RecipeIngredient {
  name: string;
  quantity: Quantity;
  optional: boolean;
  note?: string;
  itemId?: string;
}

export interface RecipePlan {
  id: string;
  dish: string;
  toppingPollId?: string;
  moveIn?: MoveInState;
  meals?: string[];
  servings: number;
  servingsSource: 'EXPLICIT' | 'ASSUMED';
  requestText: string;
  ingredients: RecipeIngredient[];
  notes?: string;
  createdAt: Date;
}

export interface Budget {
  amountIls: number;
  exclusive: boolean;
}

export type CalculationStatus = 'COMPLETE' | 'NO_COMPLETE_BASKET' | 'VERIFICATION_FAILED';

export interface VerificationReport {
  passed: boolean;
  checkedBaskets: number;
  checkedLines: number;
  failures: string[];
  checkedAt: Date;
}

export interface ItemDiagnostics {
  itemId: string;
  product: string;
  candidates: number;
  totalMatched: number;
  truncated: boolean;
  matched: number;
  uncertain: number;
  rejected: number;
  pricedOptions: number;
  skippedOptions: number;
  cachedDecisions: number;
  modelCalls: number;
  uncertainExamples: string[];
  /** Catalog names nearest to the request, when no product was accepted in any store. */
  closestProducts?: string[];
}

export interface CartCalculation {
  confirmedStock?: Record<string, string>;
  status: CalculationStatus;
  /** cart.itemsVersion at calculation time; a different value means the result is stale. */
  itemsVersion: number;
  requestFingerprint: string;
  mode: ShoppingMode;
  /** Cart item ids in the engine's item order (itemIndex -> item id). */
  itemIds: string[];
  result: BasketResult;
  /** The list bought across several stores (two or more store parts); null when no such split exists. */
  split?: SplitBasket | null;
  /** The split in the other mode, or 'same' when it buys the same products. Lets the mode change without comparing the stores again. */
  otherSplit?: SplitBasket | 'same' | null;
  /** Verified estimates for changing the mode while keeping a split order. */
  splitChoices?: Record<BasketChoiceMode, { totalPriceIls: number; storeKeys: string[] } | null>;
  verification: VerificationReport;
  itemDiagnostics: ItemDiagnostics[];
  /** When each store published the prices that were used, on the clock in Israel. */
  priceLists?: Record<string, string>;
  calculatedAt: Date;
  durationMs: number;
}

export interface Cart {
  _id: string;
  sessionId: string;
  revision: number;
  itemsVersion: number;
  mode: ShoppingMode;
  budget: Budget | null;
  items: CartItem[];
  recipePlans: RecipePlan[];
  selectedStoreKey: string | null;
  /** The stores the customer chose to compare (see comparedStoreKeys). Without a choice the default ones are compared. */
  storeKeys?: string[] | null;
  calculation: CartCalculation | null;
  /** The cart before each recent change, newest last, for undo (prices are recalculated on undo). */
  history?: CartSnapshot[];
  /** Products recently taken out of the cart, newest last, so the customer can put them back. */
  removedItems?: RemovedCartItem[];
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

export interface CartSnapshot {
  items: CartItem[];
  itemsVersion: number;
  mode: ShoppingMode;
  budget: Budget | null;
  recipePlans: RecipePlan[];
  selectedStoreKey: string | null;
  storeKeys?: string[] | null;
  at: Date;
  /** The request or edit that changed the cart after this snapshot; one snapshot per request. */
  group?: string;
}

export interface RemovedCartItem {
  item: CartItem;
  removedAt: Date;
  /** Where it was in the cart, so putting it back keeps the order. */
  position?: number;
}

/** Several questions answered together. The reply names one answer per line. */
export interface QuestionForm {
  language: Language;
  /** Shown above the fields; the message content holds the full question as text. */
  intro: string;
  /** 'repeat' starts with the last choice, already selected. 'choice' waits for the customer to pick. */
  groups: Array<{ id: 'repeat' | 'choice' | 'cart'; title?: string; options: string[] }>;
  checklist?: {
    title: string; hint: string; items: string[]; have: string; buy: string; numberSelections?: true;
    /** The items that matter for each option of the 'repeat' or 'choice' group, in the same order. */
    perOption?: string[][];
  };
  submit: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  hasPhoto?: boolean;
  content: string;
  kind: 'text' | 'clarification' | 'error';
  options?: string[];
  form?: QuestionForm;
  attachment?: ChatAttachment;
  /** Set when the customer spoke the message. */
  via?: 'voice';
  runId?: string;
  createdAt: Date;
}

export interface ProductPhotoCandidate {
  productId: string;
  name: string;
}

export type ChatAttachment =
  | { type: 'toppingPoll'; token: string }
  /** The button that moves the current basket to the store's site. */
  | { type: 'basketTransfer' }
  | { type: 'productPhotos'; candidates: ProductPhotoCandidate[] };

export interface ProductIdentification {
  clues: string[];
  terms: string[];
  candidates: ProductPhotoCandidate[];
}

export interface ShoppingChoice {
  title: string;
  description: string;
  /** A particular offer from the catalog, when the customer is choosing an exact product. */
  productId?: string;
  /** What the preparation needs, so the products at home are asked about together with the choice. */
  ingredients?: Array<{ name: string; searchTerms: string[] }>;
}

/** A remembered product to check before buying it again. */
export interface PantryCheck {
  topic: string;
  product: string;
}

export interface ShoppingChoiceMenu {
  topic: string;
  kind: 'recipe' | 'product';
  requestText: string;
  sourceMessageId: string;
  options: Array<ShoppingChoice & { button: string }>;
  /** Set when the first option repeats the last choice: the button that asks for other options. */
  differentButton?: string;
}

/** The ordered offers shown together for one cart revision. */
export interface QuantityPromotionQuestion {
  revision: number;
  offerKeys: string[];
  messageId?: string;
}

export interface PendingClarification {
  question: string;
  options: string[];
  shopping?: ShoppingChoiceMenu;
  continuation?: ShoppingContinuation;
  confirmation?: 'cart' | 'pantry';
  /** Used by pending single-product questions saved before pantryItems. */
  pantryTopic?: string;
  pantryItems?: PantryCheck[];
  form?: QuestionForm;
  savings?: { revision: number; offerKey: string };
  quantityPromotion?: QuantityPromotionQuestion;
  productIdentification?: ProductIdentification;
  receiptReview?: ReceiptReview;
}

export interface ShoppingContinuation {
  sourceMessageId: string;
  destination?: 'append' | 'replace';
  /** Held until a confirmed replacement has a validated list to save. */
  replacementBudget?: Budget | null;
  itemsVersion?: number;
  pantryAnswers?: Record<string, boolean>;
  /** The customer already went through the products at home. Anything not mentioned is bought. */
  pantryAsked?: boolean;
  selected?: { menu: ShoppingChoiceMenu; selection: ShoppingChoiceMenu['options'][number] };
}

export interface ShoppingSession {
  _id: string;
  tokenHash: string;
  /** Server-owned identity for linked suppliers, carried into a new cart on the same browser. */
  checkoutOwnerId?: string;
  messages: ChatMessage[];
  intent: string | null;
  pendingClarification: PendingClarification | null;
  /** Quantity offers already shown in this conversation, so they are not brought up again unasked. */
  offeredPromotions?: string[];
  activeRun: { runId: string; expiresAt: Date } | null;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

export interface StoreDocument {
  _id: string;
  retailer: string;
  chainId: string;
  subChainId: string;
  storeId: string;
  displayName: string;
  displayNameSource: 'DERIVED_FROM_RETAILER_AND_STORE_ID';
  productCount: number;
  weightedProductCount: number;
  snapshotDates: string[];
  priceUpdatedAtRange: { min: string | null; max: string | null };
  refresh?: StoreRefresh;
  importedAt: Date;
  updatedAt: Date;
}

/** How far the store's published price lists were read (refresh-prices.ts). */
export interface StoreRefresh {
  nextCheckAt: Date;
  /** The newest price file that was read, and the newest sale file. */
  version?: string;
  salesVersion?: string;
  format?: number;
  /** Without products that the store still sold the day before. A list of another day that agrees is believed. */
  shortList?: { date: string; missing: number };
  /** When the lists were last read without an error. */
  checkedAt?: Date;
  /** Why the last reading failed. */
  failure?: { at: Date; reason: string };
}

export interface AgentToolSummary {
  name: string;
  status: 'ok' | 'error';
  durationMs: number;
  summary: string;
}

export interface AgentRunDocument {
  _id: string;
  sessionId: string;
  status: 'running' | 'completed' | 'clarification' | 'failed' | 'cancelled';
  model: string;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  modelTurns: number;
  toolCalls: AgentToolSummary[];
  matcherModelCalls: number;
  tokenUsage: { promptTokens: number; outputTokens: number; thoughtTokens: number; totalTokens: number };
  error: string | null;
  expiresAt: Date;
}
