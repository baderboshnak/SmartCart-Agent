import { AppError } from '@/lib/shared/errors';

export const STORE_RETAILERS = ['shufersal', 'rami_levy'] as const;
export type StoreRetailer = (typeof STORE_RETAILERS)[number];

export function isStoreRetailer(value: string): value is StoreRetailer {
  return (STORE_RETAILERS as readonly string[]).includes(value);
}

export const checkoutBarcode = (code: string | null | undefined) => code?.replace(/^0+/u, '') ?? '';

/** Retailer entry points that work in a fresh browser. */
export const STORE_CART_URLS: Record<StoreRetailer, string> = {
  shufersal: 'https://www.shufersal.co.il/online/he/cart/cartsummary',
  rami_levy: 'https://www.rami-levy.co.il/he/online/market'
};

/** One product to put in the store's online cart. */
export interface TransferLine {
  /** Catalog product code (the barcode in the stores' published price lists). */
  productCode: string;
  name: string;
  packageCount: number;
}

/** A basket product on the store's own website, for customers who add products themselves. */
export interface ProductLink extends Omit<TransferLine, 'productCode'> {
  productCode: string | null;
  /** Product page when the store sells it online; otherwise a search on the store's site. */
  url: string;
  availableOnline: boolean;
  /** The store's own product code, when known (Shufersal "P_…", Rami Levy item id). */
  onlineCode: string | null;
  lookupFailed?: boolean;
  /** Produce sold by weight: the estimated grams. The customer adds it on the store's site. */
  weighedGrams?: number;
}

export type TransferLineStatus = 'ADDED' | 'SENT_UNCONFIRMED' | 'NOT_FOUND_ONLINE' | 'FAILED';

export interface TransferLineResult extends Omit<TransferLine, 'productCode'> {
  productCode: string | null;
  status: TransferLineStatus;
  detail: string | null;
  savedQuantity?: number;
  url: string;
}

/** By online product code: what SmartCart set in the customer's store cart, and the product's barcode. */
export type ManagedItems = Record<string, { quantity: number; productCode: string }>;

/** What to do with products already in the store cart that the basket does not have. */
export type ExistingCartChoice = 'keep' | 'replace';

export interface StoreTransferOptions {
  managed?: ManagedItems;
  /** Barcodes another order of the same basket sends to this retailer. */
  keep?: string[];
  /** Online codes of products the customer chose to keep in the store cart. */
  keptExisting?: string[];
  /** The customer's answer, when the store cart holds products the basket does not have. */
  existing?: ExistingCartChoice;
}

/** What one store transfer did: its lines, what SmartCart now manages there, and what it took out. */
export interface StoreTransferOutcome {
  lines: TransferLineResult[];
  managed: ManagedItems;
  /** Products an earlier transfer added that the basket no longer has, now removed. */
  removed: number;
  keptExisting: string[];
  /**
   * Set when nothing was written: the store cart already holds these products (online codes) that
   * are not in the basket, and the customer has not said whether to keep them.
   */
  existing: string[] | null;
}

/** Which products are the customer's own, and which of them go (`replace`) or stay (`keep`). */
export function existingProducts(cartCodes: Iterable<string>, ownedBySmartCart: Set<string>, options: StoreTransferOptions): {
  ask: string[] | null; remove: string[]; keptExisting: string[];
} {
  const own = [...cartCodes].filter(code => !ownedBySmartCart.has(code));
  if (options.existing === 'replace') return { ask: null, remove: own, keptExisting: [] };
  const known = new Set(options.keptExisting ?? []);
  if (options.existing !== 'keep' && own.some(code => !known.has(code))) return { ask: own, remove: [], keptExisting: [...known] };
  return { ask: null, remove: [], keptExisting: own };
}

export interface TransferResult {
  retailer: StoreRetailer;
  storeKey: string;
  lines: TransferLineResult[];
  added: number;
  /** Products from an earlier SmartCart basket taken out of the store cart. */
  removed: number;
  /**
   * Nothing was sent yet: the store cart already holds this many products the basket does not have.
   * Send again with `existing` set to keep them or replace them.
   */
  existingInStoreCart: number | null;
  unconfirmed: number;
  failed: number;
  /** Open this on any device, signed in to the same store account, to see the filled cart. */
  cartUrl: string;
}

export interface LoginResult {
  retailer: StoreRetailer;
  status: 'LOGGED_IN' | 'CODE_SENT';
  message: string;
}

export interface StoreConnection {
  retailer: StoreRetailer;
  /** Whether the configured checkout service can perform operations for this retailer. */
  available?: boolean;
  connected: boolean;
  /** The account name the customer typed, shown so they know which account is linked. */
  account: string | null;
  connectedAt: string | null;
}

export interface CheckoutStatus {
  /** False when this server cannot run the store browser; product links still work. */
  enabled: boolean;
  connections: StoreConnection[];
}

const storeErrorStatus = {
  STORE_LOGIN_FAILED: 502, STORE_TRANSFER_FAILED: 502, STORE_NOT_LOGGED_IN: 409, STORE_BUSY: 429,
  STORE_LOGIN_UNAVAILABLE: 503, STORE_BROWSER_UNAVAILABLE: 503, STORE_NETWORK_UNAVAILABLE: 503,
  STORE_ACCESS_DENIED: 503, STORE_GEOGRAPHIC_RESTRICTION: 503, STORE_SECURITY_CHALLENGE: 503,
  STORE_RATE_LIMITED: 429, STORE_ACCESS_NOT_APPROVED: 503, STORE_CODE_EXPIRED: 409,
  STORE_CODE_REJECTED: 422, STORE_OPERATION_TIMEOUT: 504
} as const;

export class StoreError extends AppError {
  constructor(message: string, code: keyof typeof storeErrorStatus, options: { cause?: unknown } = {}) {
    super(message, { status: storeErrorStatus[code], code, ...options });
  }
}
