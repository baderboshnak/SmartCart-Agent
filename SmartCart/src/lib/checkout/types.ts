import { AppError } from '@/lib/shared/errors';

export const STORE_RETAILERS = ['shufersal', 'rami_levy'] as const;
export type StoreRetailer = (typeof STORE_RETAILERS)[number];

export function isStoreRetailer(value: string): value is StoreRetailer {
  return (STORE_RETAILERS as readonly string[]).includes(value);
}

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
}

export type TransferLineStatus = 'ADDED' | 'SENT_UNCONFIRMED' | 'NOT_FOUND_ONLINE' | 'FAILED';

export interface TransferLineResult extends Omit<TransferLine, 'productCode'> {
  productCode: string | null;
  status: TransferLineStatus;
  detail: string | null;
  savedQuantity?: number;
  url: string;
}

export interface TransferResult {
  retailer: StoreRetailer;
  storeKey: string;
  lines: TransferLineResult[];
  added: number;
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

export class StoreError extends AppError {
  constructor(message: string, code: 'STORE_LOGIN_FAILED' | 'STORE_NOT_LOGGED_IN' | 'STORE_TRANSFER_FAILED' | 'STORE_BUSY', options: { cause?: unknown } = {}) {
    super(message, { status: code === 'STORE_NOT_LOGGED_IN' ? 409 : code === 'STORE_BUSY' ? 429 : 502, code, ...options });
  }
}
