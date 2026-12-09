import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type { Page } from 'playwright';
import { captureState, finishPendingLogin, hasPendingLogin, holdPendingLogin, withStoreContext, type StoreState } from '@/lib/checkout/browser';
import { decryptJson, encryptJson, parseSessionKey } from '@/lib/checkout/crypto';
import { ramiLevySearchUrl, resolveProductLinks, shufersalSearchUrl } from '@/lib/checkout/links';
import { checkRamiLevyStock, completeRamiLevyLogin, startRamiLevyLogin, transferToRamiLevy } from '@/lib/checkout/rami-levy';
import { loginShufersal, requireShufersalAccount, transferToShufersal } from '@/lib/checkout/shufersal';
import { CHECKOUT_CONFIRMATION_MS, type CheckoutStockOffer } from '@/lib/checkout/stock';
import { cancelStoreSmsChallenge, serveSmsChallenge, submitStoreSmsCode } from '@/lib/checkout/sms-challenge';
import {
  checkoutBarcode, isStoreRetailer, STORE_CART_URLS, STORE_RETAILERS, StoreError,
  type CheckoutStatus, type ExistingCartChoice, type LoginResult, type ManagedItems, type ProductLink, type StoreRetailer, type StoreTransferOutcome, type TransferLine, type TransferLineResult, type TransferResult
} from '@/lib/checkout/types';
import { deleteStoreSession, getStoreSession, listStoreSessions, refreshStoreSession, saveStoreSession, storeSessionId } from '@/lib/db/store-sessions.repository';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getCheckoutConfig } from '@/lib/env';
import { AppError, ConflictError, RateLimitError, ValidationError } from '@/lib/shared/errors';
import type { Cart } from '@/lib/shared/types';
import { shownBaskets } from '@/lib/shopping/optimizer';

const RETAILER_NAMES: Record<StoreRetailer, string> = { shufersal: 'Shufersal', rami_levy: 'Rami Levy' };
const LOGIN_LIMIT = { attempts: 10, windowMs: 10 * 60 * 1000 };

function checkoutKey(): Buffer | null {
  const config = getCheckoutConfig();
  if (!config.enabled) return null;
  try {
    return parseSessionKey(config.sessionKey);
  } catch {
    return null;
  }
}

/** True when this server can fill store carts (a hidden browser and an encryption key). */
export function checkoutEnabled(): boolean {
  return checkoutKey() !== null;
}

export function requireCheckout(): Buffer {
  const key = checkoutKey();
  if (!key) {
    throw new AppError('This SmartCart server cannot fill store carts. Use the product links instead.', { status: 403, code: 'CHECKOUT_DISABLED' });
  }
  return key;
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
    // So only the first line is logged, and nothing for the login steps.
    const signingIn = /login|code/u.test(action);
    const reason = error instanceof Error && !signingIn ? error.message.split('\n')[0]!.slice(0, 200) : '';
    console.error(`[smartcart] ${retailer} ${action} failed`, error instanceof Error ? error.name : 'Unknown error', reason);
    throw new StoreError(`${RETAILER_NAMES[retailer]} did not respond as expected. Try again in a minute.`,
      signingIn ? 'STORE_LOGIN_FAILED' : 'STORE_TRANSFER_FAILED', { cause: error });
  }
}

async function saveState(db: Db, key: Buffer, sessionId: string, retailer: StoreRetailer, state: StoreState, account: string): Promise<string> {
  const encryptedState = encryptJson(state, key, storeSessionId(sessionId, retailer));
  await saveStoreSession(db, { sessionId, retailer, account, encryptedState });
  return encryptedState;
}

async function loadState(db: Db, key: Buffer, sessionId: string, retailer: StoreRetailer): Promise<{ state: StoreState; encryptedState: string; managedItems: ManagedItems; keptExisting: string[] } | null> {
  const saved = await getStoreSession(db, sessionId, retailer);
  if (!saved) return null;
  try {
    return { state: decryptJson<StoreState>(saved.encryptedState, key, saved._id), encryptedState: saved.encryptedState, managedItems: saved.managedItems ?? {}, keptExisting: saved.keptExisting ?? [] };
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
export async function loginToStore(db: Db, sessionId: string, input: LoginInput,
  options: { defer?: (work: Promise<unknown>) => void; signal?: AbortSignal } = {}): Promise<LoginResult> {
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
    if (process.env.VERCEL === '1' && options.defer) {
      await submitStoreSmsCode(db, sessionId, key, input.code, options.signal);
      return { retailer, status: 'LOGGED_IN', message: 'Your Rami Levy account is linked.' };
    }
    if (!hasPendingLogin(storeKey)) throw new StoreError('The code request expired. Ask for a new code.', 'STORE_LOGIN_FAILED');
    const { state, account } = await guard(retailer, 'verify code', () => finishPendingLogin(storeKey, page => completeRamiLevyLogin(page, input.code)));
    await saveState(db, key, sessionId, retailer, state, account);
    return { retailer, status: 'LOGGED_IN', message: 'Your Rami Levy account is linked.' };
  }

  countLoginAttempt(sessionId);
  const defer = options.defer;
  if (process.env.VERCEL === '1' && defer) {
    return new Promise<LoginResult>((resolve, reject) => {
      const browserKey = `${storeKey}:sms:${randomUUID()}`;
      const work = guard(retailer, 'send code', () => withStoreContext(browserKey, undefined, (page, browser) =>
        serveSmsChallenge(db, sessionId, key, {
          async send() {
            if (!await startRamiLevyLogin(page, input.username)) {
              throw new StoreError('Rami Levy did not ask for a code. Try again.', 'STORE_LOGIN_FAILED');
            }
          },
          ready: () => resolve({ retailer, status: 'CODE_SENT', message: 'Rami Levy is waiting for a verification code. Check your email and SMS messages.' }),
          verify: code => completeRamiLevyLogin(page, code),
          save: async () => {
            const encrypted = await saveState(db, key, sessionId, retailer, await captureState(browser), input.username);
            return () => deleteStoreSession(db, sessionId, retailer, encrypted);
          }
        }), 250_000)
      );
      defer(work.catch(reject));
    });
  }
  const codeSent = await guard(retailer, 'send code', () => holdPendingLogin(storeKey, input.username, page => startRamiLevyLogin(page, input.username)));
  if (!codeSent) throw new StoreError('Rami Levy did not ask for a code. Try again.', 'STORE_LOGIN_FAILED');
  return { retailer, status: 'CODE_SENT', message: 'Rami Levy is waiting for a verification code. Check your email and SMS messages.' };
}

export async function disconnectStore(db: Db, sessionId: string, retailer: StoreRetailer): Promise<void> {
  if (retailer === 'rami_levy' && process.env.VERCEL === '1') await cancelStoreSmsChallenge(db, sessionId);
  await deleteStoreSession(db, sessionId, retailer);
}

/** One verified store order in the basket shown to the customer, with equal products merged. */
export function basketTransferLines(cart: Cart, storeKey?: string | null): { retailer: StoreRetailer; storeKey: string; lines: TransferLine[]; uncoded: ProductLink[] } {
  const { parts } = shownBaskets(cart);
  if (!parts.length) throw new ValidationError('There is no complete, verified basket yet.');
  const basket = storeKey ? parts.find(part => part.storeKey === storeKey) : parts.length === 1 ? parts[0] : undefined;
  if (!basket) throw new ValidationError(storeKey ? 'That store is not part of the basket.' : 'Choose which store order to send.');
  if (!isStoreRetailer(basket.retailer)) throw new ValidationError(`${basket.retailer} is not supported.`);
  const merged = new Map<string, TransferLine>();
  const uncoded = new Map<string, ProductLink>();
  const searchUrl = basket.retailer === 'shufersal' ? shufersalSearchUrl : ramiLevySearchUrl;
  for (const item of basket.items) {
    for (const product of item.products) {
      if (product.packageCount <= 0) continue;
      // Produce sold by weight is not a package count: the customer adds the weight on the site.
      if (product.package?.isWeighted) {
        const grams = product.package.unit === 'g' ? product.package.quantity : null;
        uncoded.set(`weighed:${product.productId}`, { productCode: null, name: product.productName, packageCount: 1,
          onlineCode: null, availableOnline: false, url: searchUrl(product.productName), ...(grams ? { weighedGrams: grams } : {}) });
        continue;
      }
      if (!product.productCode) {
        const key = product.productId || product.productName;
        const existing = uncoded.get(key);
        if (existing) existing.packageCount += product.packageCount;
        else uncoded.set(key, { productCode: null, name: product.productName, packageCount: product.packageCount,
          onlineCode: null, availableOnline: false, url: searchUrl(product.productName) });
        continue;
      }
      const existing = merged.get(product.productCode);
      if (existing) existing.packageCount += product.packageCount;
      else merged.set(product.productCode, { productCode: product.productCode, name: product.productName, packageCount: product.packageCount });
    }
  }
  return { retailer: basket.retailer, storeKey: basket.storeKey, lines: [...merged.values()], uncoded: [...uncoded.values()] };
}

/** Links to every basket product on the store's website. Needs no login and no browser. */
export async function basketLinks(cart: Cart, partKey?: string | null): Promise<{ retailer: StoreRetailer; storeKey: string; links: ProductLink[]; cartUrl: string }> {
  const { retailer, storeKey, lines, uncoded } = basketTransferLines(cart, partKey);
  const links = await guard(retailer, 'links', () => resolveProductLinks(retailer, lines, { ramiLevyStore: getCheckoutConfig().ramiLevyDefaultStoreId }));
  return { retailer, storeKey, links: [...links, ...uncoded], cartUrl: STORE_CART_URLS[retailer] };
}

async function connectedShufersalProducts(page: Page, lines: TransferLine[]): Promise<ProductLink[]> {
  return resolveProductLinks('shufersal', lines, {
    ramiLevyStore: getCheckoutConfig().ramiLevyDefaultStoreId,
    fresh: true,
    fetch: async input => {
      const response = await page.request.get(String(input), {
        maxRedirects: 0, timeout: 4_000, headers: { 'Cache-Control': 'no-cache' }
      });
      try {
        const location = response.headers().location;
        return new Response(response.status() === 200 ? await response.text() : null, {
          status: response.status(), headers: location ? { Location: location } : {}
        });
      } finally {
        await response.dispose();
      }
    }
  });
}

/** Check live offers in the customer's retail session without changing the supplier cart. */
export async function checkConnectedStock(db: Db, ownerId: string, retailer: StoreRetailer, lines: TransferLine[]): Promise<Map<string, CheckoutStockOffer>> {
  const key = checkoutKey();
  const saved = key && await loadState(db, key, ownerId, retailer);
  if (!saved) throw new StoreError(`Link your ${RETAILER_NAMES[retailer]} account first.`, 'STORE_NOT_LOGGED_IN');
  if (!lines.length) return new Map();
  try {
    const { result } = await guard(retailer, 'stock check', () => withStoreContext<Map<string, CheckoutStockOffer>>(storeSessionId(ownerId, retailer), saved.state, async page => {
      if (retailer === 'shufersal') {
        await requireShufersalAccount(page);
        const products = await connectedShufersalProducts(page, lines);
        return new Map(products.flatMap(line => line.productCode ? [[line.productCode, {
          status: line.stock === 'inStock' && line.purchaseLimit !== undefined && line.packageCount > line.purchaseLimit
            ? 'quantityUnavailable' : line.stock ?? 'unknown',
          ...(line.onlineCode ? { onlineCode: line.onlineCode } : {})
        }] as const] : []));
      }
      const { stock } = await checkRamiLevyStock(page, [...new Set(lines.map(line => checkoutBarcode(line.productCode)))], getCheckoutConfig().ramiLevyDefaultStoreId);
      return new Map(lines.map(line => [line.productCode, { status: stock.get(checkoutBarcode(line.productCode)) ?? 'unknown' }]));
    }, 20_000));
    return result;
  } catch (error) {
    if (error instanceof StoreError && error.code === 'STORE_NOT_LOGGED_IN') {
      await deleteStoreSession(db, ownerId, retailer, saved.encryptedState);
    }
    throw error;
  }
}

/**
 * Fill the customer's store cart with one order of the basket. When the store cart already holds
 * other products, nothing is written until the customer says whether to keep them (`existing`).
 */
export async function transferBasket(
  db: Db, sessionId: string, cart: Cart, partKey?: string | null, checkoutOwnerId = sessionId, existing?: ExistingCartChoice
): Promise<TransferResult> {
  const key = requireCheckout();
  const { retailer, storeKey, lines, uncoded } = basketTransferLines(cart, partKey);
  const notImportable = uncoded.map(({ productCode, name, packageCount, url, weighedGrams }): TransferLineResult => ({
    productCode, name, packageCount, url, status: 'FAILED',
    detail: weighedGrams ? `Sold by weight: add about ${weighedGrams} g on the store's website.` : 'No supplier code is available. Search the store by product name.'
  }));
  const cartUrl = STORE_CART_URLS[retailer];
  if (notImportable.length) {
    return { retailer, storeKey, lines: notImportable, added: 0, removed: 0, unconfirmed: 0, failed: notImportable.length,
      requestedLines: lines.length + notImportable.length, cartUrl, existingInStoreCart: null };
  }
  const saved = await loadState(db, key, checkoutOwnerId, retailer);
  // Nothing to send and nothing from an earlier basket to take out.
  if (!lines.length && !Object.keys(saved?.managedItems ?? {}).length) {
    return { retailer, storeKey, lines: notImportable, added: 0, removed: 0, unconfirmed: 0, failed: notImportable.length, cartUrl, existingInStoreCart: null };
  }
  if (!saved) throw new StoreError(`Link your ${RETAILER_NAMES[retailer]} account first.`, 'STORE_NOT_LOGGED_IN');
  // Products other orders of a split basket send to the same retailer stay in its cart.
  const keep = shownBaskets(cart).parts
    .filter(part => part.retailer === retailer && part.storeKey !== storeKey)
    .flatMap(part => part.items.flatMap(item => item.products.map(product => product.productCode)))
    .filter((code): code is string => Boolean(code));
  const beforeWrite = async () => {
    const latest = await getOrCreateCart(db, sessionId);
    if (latest.revision !== cart.revision) throw new ConflictError();
  };
  const transferOptions = { managed: saved.managedItems, keep, keptExisting: saved.keptExisting, existing, beforeWrite };
  const storeSession = storeSessionId(checkoutOwnerId, retailer);

  const config = getCheckoutConfig();
  let outcome: { result: StoreTransferOutcome; state: StoreState };
  try {
    outcome = await guard(retailer, 'transfer', () => withStoreContext(storeSession, saved.state, async page => {
      await beforeWrite();
      const products = retailer === 'shufersal' ? await connectedShufersalProducts(page, lines) : null;
      return products ? transferToShufersal(page, products, transferOptions) : transferToRamiLevy(page, lines, config.ramiLevyDefaultStoreId, transferOptions);
    }));
  } catch (error) {
    if (error instanceof StoreError && error.code === 'STORE_NOT_LOGGED_IN') await deleteStoreSession(db, checkoutOwnerId, retailer, saved.encryptedState);
    throw error;
  }
  // Save the refreshed cookies so the login lasts as long as the store allows.
  // and remember what SmartCart now has in that cart.
  await refreshStoreSession(db, storeSession, saved.encryptedState, encryptJson(outcome.state, key, storeSession),
    { managedItems: outcome.result.managed, keptExisting: outcome.result.keptExisting });
  if (outcome.result.existing) {
    return { retailer, storeKey, lines: [], added: 0, removed: 0, unconfirmed: 0, failed: 0, cartUrl, existingInStoreCart: outcome.result.existing.length };
  }

  const added = outcome.result.lines.filter(line => line.status === 'ADDED').length;
  const unconfirmed = outcome.result.lines.filter(line => line.status === 'SENT_UNCONFIRMED').length;
  const results = [...outcome.result.lines, ...notImportable];
  return { retailer, storeKey, lines: results, added, removed: outcome.result.removed, unconfirmed,
    failed: results.length - added - unconfirmed, requestedLines: lines.length,
    ...(added > 0 && added === lines.length ? { validUntil: Date.now() + CHECKOUT_CONFIRMATION_MS } : {}),
    cartUrl, existingInStoreCart: null };
}
