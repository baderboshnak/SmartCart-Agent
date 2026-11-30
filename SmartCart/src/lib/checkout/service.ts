import type { Db } from 'mongodb';
import { finishPendingLogin, hasPendingLogin, holdPendingLogin, withStoreContext, type StoreState } from '@/lib/checkout/browser';
import { decryptJson, encryptJson, parseSessionKey } from '@/lib/checkout/crypto';
import { resolveProductLinks } from '@/lib/checkout/links';
import { completeRamiLevyLogin, startRamiLevyLogin, transferToRamiLevy } from '@/lib/checkout/rami-levy';
import { loginShufersal, transferToShufersal } from '@/lib/checkout/shufersal';
import {
  isStoreRetailer, STORE_CART_URLS, STORE_RETAILERS, StoreError,
  type CheckoutStatus, type LoginResult, type ProductLink, type StoreRetailer, type TransferLine, type TransferLineResult, type TransferResult
} from '@/lib/checkout/types';
import { deleteStoreSession, getStoreSession, listStoreSessions, refreshStoreSession, saveStoreSession, storeSessionId } from '@/lib/db/store-sessions.repository';
import { getCheckoutConfig } from '@/lib/env';
import { AppError, RateLimitError, ValidationError } from '@/lib/shared/errors';
import type { Cart } from '@/lib/shared/types';
import { shownBaskets } from '@/lib/shopping/optimizer';

const RETAILER_NAMES: Record<StoreRetailer, string> = { shufersal: 'Shufersal', rami_levy: 'Rami Levy' };
const LOGIN_LIMIT = { attempts: 10, windowMs: 10 * 60 * 1000 };

/** True when this server can fill store carts (a hidden browser and an encryption key). */
export function checkoutEnabled(): boolean {
  const config = getCheckoutConfig();
  if (!config.enabled) return false;
  try {
    parseSessionKey(config.sessionKey);
    return true;
  } catch {
    return false;
  }
}

function requireCheckout(): Buffer {
  const config = getCheckoutConfig();
  if (!config.enabled) {
    throw new AppError('This SmartCart server cannot fill store carts. Use the product links instead.', { status: 403, code: 'CHECKOUT_DISABLED' });
  }
  return parseSessionKey(config.sessionKey);
}

// Login attempts per shopping session, kept in server memory.
const globalStore = globalThis as typeof globalThis & { __smartcartStoreLoginAttempts?: Map<string, number[]> };
const loginAttempts = (globalStore.__smartcartStoreLoginAttempts ??= new Map<string, number[]>());

function countLoginAttempt(sessionId: string): void {
  const now = Date.now();
  const recent = (loginAttempts.get(sessionId) ?? []).filter(at => now - at < LOGIN_LIMIT.windowMs);
  if (recent.length >= LOGIN_LIMIT.attempts) throw new RateLimitError('Too many store login attempts. Wait a few minutes and try again.');
  recent.push(now);
  loginAttempts.set(sessionId, recent);
}

/** Unexpected browser errors become one clear message; details go to the server log only. */
async function guard<T>(retailer: StoreRetailer, action: string, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof AppError) throw error;
    // Browser errors can include form values from the Playwright call log.
    console.error(`[smartcart] ${retailer} ${action} failed`, error instanceof Error ? error.name : 'Unknown error');
    throw new StoreError(`${RETAILER_NAMES[retailer]} did not respond as expected. Try again in a minute.`, 'STORE_TRANSFER_FAILED', { cause: error });
  }
}

async function saveState(db: Db, key: Buffer, sessionId: string, retailer: StoreRetailer, state: StoreState, account: string): Promise<void> {
  const encryptedState = encryptJson(state, key, storeSessionId(sessionId, retailer));
  await saveStoreSession(db, { sessionId, retailer, account, encryptedState });
}

async function loadState(db: Db, key: Buffer, sessionId: string, retailer: StoreRetailer): Promise<{ state: StoreState; encryptedState: string } | null> {
  const saved = await getStoreSession(db, sessionId, retailer);
  if (!saved) return null;
  try {
    return { state: decryptJson<StoreState>(saved.encryptedState, key, saved._id), encryptedState: saved.encryptedState };
  } catch {
    // Unreadable (for example after the key changed): the customer logs in again.
    await deleteStoreSession(db, sessionId, retailer, saved.encryptedState);
    return null;
  }
}

export async function getCheckoutStatus(db: Db, sessionId: string): Promise<CheckoutStatus> {
  const saved = await listStoreSessions(db, sessionId);
  return {
    enabled: checkoutEnabled(),
    connections: STORE_RETAILERS.map(retailer => {
      const session = saved.find(entry => entry.retailer === retailer);
      return {
        retailer,
        connected: Boolean(session),
        account: session?.account || null,
        connectedAt: session ? new Date(session.connectedAt).toISOString() : null
      };
    })
  };
}

export type LoginInput =
  | { retailer: 'shufersal'; username: string; password: string }
  | { retailer: 'rami_levy'; username: string }
  | { retailer: 'rami_levy'; code: string };

/** Log in to the customer's own store account on the server. Only the resulting session is kept, encrypted. */
export async function loginToStore(db: Db, sessionId: string, input: LoginInput): Promise<LoginResult> {
  const key = requireCheckout();
  const { retailer } = input;
  const storeKey = storeSessionId(sessionId, retailer);

  if (input.retailer === 'shufersal') {
    countLoginAttempt(sessionId);
    const { state } = await guard(retailer, 'login', () => withStoreContext(storeKey, undefined, page => loginShufersal(page, input.username, input.password)));
    await saveState(db, key, sessionId, retailer, state, input.username);
    return { retailer, status: 'LOGGED_IN', message: 'Your Shufersal account is linked.' };
  }

  if ('code' in input) {
    if (!hasPendingLogin(storeKey)) throw new StoreError('The code request expired. Ask for a new code.', 'STORE_LOGIN_FAILED');
    const { state, account } = await guard(retailer, 'verify code', () => finishPendingLogin(storeKey, page => completeRamiLevyLogin(page, input.code)));
    await saveState(db, key, sessionId, retailer, state, account);
    return { retailer, status: 'LOGGED_IN', message: 'Your Rami Levy account is linked.' };
  }

  countLoginAttempt(sessionId);
  const codeSent = await guard(retailer, 'send code', () => holdPendingLogin(storeKey, input.username, page => startRamiLevyLogin(page, input.username)));
  if (!codeSent) throw new StoreError('Rami Levy did not ask for a code. Try again.', 'STORE_LOGIN_FAILED');
  return { retailer, status: 'CODE_SENT', message: 'Rami Levy sent you a code by SMS. Type it here.' };
}

export async function disconnectStore(db: Db, sessionId: string, retailer: StoreRetailer): Promise<void> {
  await deleteStoreSession(db, sessionId, retailer);
}

/** One verified store order in the basket shown to the customer, with equal products merged. */
export function basketTransferLines(cart: Cart, storeKey?: string | null): { retailer: StoreRetailer; storeKey: string; lines: TransferLine[] } {
  const { parts } = shownBaskets(cart);
  if (!parts.length) throw new ValidationError('There is no complete, verified basket yet.');
  const basket = storeKey ? parts.find(part => part.storeKey === storeKey) : parts.length === 1 ? parts[0] : undefined;
  if (!basket) throw new ValidationError(storeKey ? 'That store is not part of the basket.' : 'Choose which store order to send.');
  if (!isStoreRetailer(basket.retailer)) throw new ValidationError(`${basket.retailer} is not supported.`);
  const merged = new Map<string, TransferLine>();
  for (const item of basket.items) {
    for (const product of item.products) {
      if (!product.productCode || product.packageCount <= 0) continue;
      const existing = merged.get(product.productCode);
      if (existing) existing.packageCount += product.packageCount;
      else merged.set(product.productCode, { productCode: product.productCode, name: product.productName, packageCount: product.packageCount });
    }
  }
  if (!merged.size) throw new ValidationError('The basket has no products with store codes.');
  return { retailer: basket.retailer, storeKey: basket.storeKey, lines: [...merged.values()] };
}

/** Links to every basket product on the store's website. Needs no login and no browser. */
export async function basketLinks(cart: Cart, partKey?: string | null): Promise<{ retailer: StoreRetailer; storeKey: string; links: ProductLink[]; cartUrl: string }> {
  const { retailer, storeKey, lines } = basketTransferLines(cart, partKey);
  const links = await guard(retailer, 'links', () => resolveProductLinks(retailer, lines, { ramiLevyStore: getCheckoutConfig().ramiLevyDefaultStoreId }));
  return { retailer, storeKey, links, cartUrl: STORE_CART_URLS[retailer] };
}

/** Fill the customer's own store cart on the server. They then open the cart on any device. */
export async function transferBasket(db: Db, sessionId: string, cart: Cart, partKey?: string | null): Promise<TransferResult> {
  const key = requireCheckout();
  const { retailer, storeKey, lines } = basketTransferLines(cart, partKey);
  const saved = await loadState(db, key, sessionId, retailer);
  if (!saved) throw new StoreError(`Link your ${RETAILER_NAMES[retailer]} account first.`, 'STORE_NOT_LOGGED_IN');
  const storeSession = storeSessionId(sessionId, retailer);

  const config = getCheckoutConfig();
  const products = retailer === 'shufersal'
    ? await guard(retailer, 'links', () => resolveProductLinks(retailer, lines, { ramiLevyStore: config.ramiLevyDefaultStoreId }))
    : null;

  let outcome: { result: TransferLineResult[]; state: StoreState };
  try {
    outcome = await guard(retailer, 'transfer', () => withStoreContext(storeSession, saved.state, page => products
      ? transferToShufersal(page, products)
      : transferToRamiLevy(page, lines, config.ramiLevyDefaultStoreId)));
  } catch (error) {
    if (error instanceof StoreError && error.code === 'STORE_NOT_LOGGED_IN') await deleteStoreSession(db, sessionId, retailer, saved.encryptedState);
    throw error;
  }
  // Save the refreshed cookies so the login lasts as long as the store allows.
  await refreshStoreSession(db, storeSession, saved.encryptedState, encryptJson(outcome.state, key, storeSession));

  const added = outcome.result.filter(line => line.status === 'ADDED').length;
  const unconfirmed = outcome.result.filter(line => line.status === 'SENT_UNCONFIRMED').length;
  return { retailer, storeKey, lines: outcome.result, added, unconfirmed, failed: outcome.result.length - added - unconfirmed, cartUrl: STORE_CART_URLS[retailer] };
}
