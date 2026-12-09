import type { ConstraintEvidence, EngineQuantity } from '@engine/engine-types.mjs';
import type { BasketMode, BasketResult, SplitBasket } from '@engine/smartcart-basket-optimizer.mjs';
import type { MoveInState } from '@/lib/shared/move-in';
import type { ReceiptReview } from '@/lib/shared/receipt';

export type { CatalogRecord, ConstraintEvidence, EngineItem, RequirementCheck } from '@engine/engine-types.mjs';

export type ShoppingMode = BasketMode;
export const BASKET_CHOICE_MODES = ['cheapest', 'preferences-first'] as const satisfies readonly ShoppingMode[];
export type BasketChoiceMode = (typeof BASKET_CHOICE_MODES)[number];
export const SHOPPING_MODES = ['balanced', ...BASKET_CHOICE_MODES] as const satisfies readonly ShoppingMode[];
export const DEFAULT_MAX_PREMIUM_PCT = 15;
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
}

export interface CartCalculation {
  confirmedStock?: Record<string, string>;
  status: CalculationStatus;
  /** cart.itemsVersion at calculation time; a different value means the result is stale. */
  itemsVersion: number;
  requestFingerprint: string;
  mode: ShoppingMode;
  maxPremiumPct: number;
  /** Cart item ids in the engine's item order (itemIndex -> item id). */
  itemIds: string[];
  result: BasketResult;
  /** The list bought across several stores (two or more store parts); null when no such split exists. */
  split?: SplitBasket | null;
  /** Verified estimates for changing the mode while keeping a split order. */
  splitChoices?: Record<BasketChoiceMode, { totalPriceIls: number; storeKeys: string[] } | null>;
  verification: VerificationReport;
  itemDiagnostics: ItemDiagnostics[];
  catalog: { snapshotDates: string[]; priceUpdatedAtRange: { min: string | null; max: string | null } };
  calculatedAt: Date;
  durationMs: number;
}

export interface Cart {
  _id: string;
  sessionId: string;
  revision: number;
  itemsVersion: number;
  mode: ShoppingMode;
  maxPremiumPct: number;
  budget: Budget | null;
  items: CartItem[];
  recipePlans: RecipePlan[];
  selectedStoreKey: string | null;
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
  maxPremiumPct: number;
  budget: Budget | null;
  recipePlans: RecipePlan[];
  selectedStoreKey: string | null;
  at: Date;
  /** The request or edit that changed the cart after this snapshot; one snapshot per request. */
  group?: string;
}

export interface RemovedCartItem {
  item: CartItem;
  removedAt: Date;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  hasPhoto?: boolean;
  content: string;
  kind: 'text' | 'clarification' | 'error';
  options?: string[];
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
}

export interface ShoppingChoiceMenu {
  topic: string;
  kind: 'recipe' | 'product';
  requestText: string;
  sourceMessageId: string;
  options: Array<ShoppingChoice & { button: string }>;
  differentButton?: string;
}

export interface PendingClarification {
  question: string;
  options: string[];
  shopping?: ShoppingChoiceMenu;
  continuation?: ShoppingContinuation;
  confirmation?: 'cart' | 'pantry';
  pantryTopic?: string;
  savings?: { revision: number; offerKey: string };
  productIdentification?: ProductIdentification;
  receiptReview?: ReceiptReview;
}

export interface ShoppingContinuation {
  sourceMessageId: string;
  destination?: 'append' | 'replace';
  itemsVersion?: number;
  pantryAnswers?: Record<string, boolean>;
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
  importedAt: Date;
  updatedAt: Date;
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
