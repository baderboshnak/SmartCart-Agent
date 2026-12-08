import { access } from 'node:fs/promises';
import type { Browser, BrowserContext, Page } from 'playwright';
import { checkoutFailureReason, logCheckoutFailure } from '@/lib/checkout/diagnostics';
import { getCheckoutConfig } from '@/lib/env';
import type { StoreRetailer } from '@/lib/checkout/types';
import { StoreError } from '@/lib/checkout/types';
import { createLimiter, type Limiter } from '@/lib/shopping/limiter';

// The server fills customers' store carts with one hidden Chromium. Every customer gets a fresh,
// isolated browser context loaded with their own saved store login, so customers never share
// cookies. Customers use any device: they only open the store's cart link afterwards.
// The registries live on globalThis to survive dev hot reloads. Pending verification requires
// the same persistent process to handle the original request and the code submission.

/** The browser's saved cookies and storage (Playwright storageState). */
export type StoreState = Awaited<ReturnType<BrowserContext['storageState']>>;

interface PendingLogin {
  context: BrowserContext;
  page: Page;
  account: string;
  timer: NodeJS.Timeout;
  attempts: number;
}

const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;
/** Longest a login or cart fill may take; afterwards its context is closed so nothing waits forever. */
const STORE_TASK_TIMEOUT_MS = 120_000;

function withDeadline<T>(task: Promise<T>, timeoutMs = STORE_TASK_TIMEOUT_MS): Promise<T> {
  task.catch(() => {}); // A task stopped by the deadline rejects later; that rejection is expected.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreError('The store operation timed out.', 'STORE_OPERATION_TIMEOUT')), timeoutMs);
  });
  return Promise.race([task, deadline]).finally(() => clearTimeout(timer));
}
const MAX_PENDING_LOGINS = 25;

const globalStore = globalThis as typeof globalThis & {
  __smartcartStoreBrowser?: Promise<Browser>;
  __smartcartStoreLimiter?: Limiter;
  __smartcartStoreLocks?: Map<string, Promise<unknown>>;
  __smartcartPendingLogins?: Map<string, PendingLogin>;
};
const locks = (globalStore.__smartcartStoreLocks ??= new Map());
const pendingLogins = (globalStore.__smartcartPendingLogins ??= new Map());

async function launchBrowser(): Promise<Browser> {
  if (process.env.VERCEL === '1') {
    throw new StoreError('Configure the persistent SmartCart checkout service for this deployment.', 'STORE_BROWSER_UNAVAILABLE');
  }
  let stage = 'browser.import';
  try {
    const { chromium } = await import('playwright');
    stage = 'browser.executable';
    await access(chromium.executablePath());
    stage = 'browser.launch';
    return await chromium.launch({ headless: true, channel: 'chromium', timeout: 15_000 });
  } catch (error) {
    logCheckoutFailure(stage, error, { node: process.versions.node, platform: process.platform, arch: process.arch,
      legacyProxyConfigured: Boolean(process.env.SMARTCART_STORE_PROXY?.trim()) });
    const missing = stage === 'browser.executable' || checkoutFailureReason(error) === 'browser-executable-missing';
    throw new StoreError(missing
      ? 'The Playwright Chromium executable is missing from the checkout service.'
      : 'The checkout service could not start Chromium.', 'STORE_BROWSER_UNAVAILABLE', { cause: error });
  }
}

async function getBrowser(): Promise<Browser> {
  let pending = globalStore.__smartcartStoreBrowser;
  if (!pending) {
    pending = launchBrowser();
    globalStore.__smartcartStoreBrowser = pending;
    const reset = () => { if (globalStore.__smartcartStoreBrowser === pending) globalStore.__smartcartStoreBrowser = undefined; };
    pending.then(browser => browser.on('disconnected', reset), reset);
  }
  return pending;
}

function limiter(): Limiter {
  return (globalStore.__smartcartStoreLimiter ??= createLimiter(getCheckoutConfig().maxBrowsers));
}

async function newStoreContext(state?: StoreState): Promise<BrowserContext> {
  const browser = await getBrowser();
  try {
    const context = await browser.newContext({
      storageState: state ? stripRamiLevyCache(structuredClone(state)) : undefined,
      locale: 'he-IL',
      timezoneId: 'Asia/Jerusalem',
      viewport: { width: 1400, height: 900 }
    });
    context.setDefaultTimeout(20_000);
    return context;
  } catch (error) {
    logCheckoutFailure('browser.context', error, { storedState: Boolean(state) });
    throw new StoreError('The checkout service could not open a browser session.', 'STORE_BROWSER_UNAVAILABLE', { cause: error });
  }
}

async function newStorePage(context: BrowserContext): Promise<Page> {
  try {
    return await context.newPage();
  } catch (error) {
    logCheckoutFailure('browser.page', error);
    throw new StoreError('The checkout service could not open a browser page.', 'STORE_BROWSER_UNAVAILABLE', { cause: error });
  }
}

export async function checkStoreBrowser(): Promise<{ chromium: string }> {
  const context = await newStoreContext();
  try {
    await newStorePage(context);
    return { chromium: context.browser()!.version() };
  } finally {
    await context.close().catch(() => {});
  }
}

export async function closeStoreBrowser(): Promise<void> {
  await Promise.all([...pendingLogins.keys()].map(dropPendingLogin));
  const browser = await globalStore.__smartcartStoreBrowser?.catch(() => undefined);
  await browser?.close();
}

/** Keep retailer sign-in and branch selection while the site reloads its basket from the account. */
function stripRamiLevyCache(state: StoreState): StoreState {
  for (const origin of state.origins) {
    if (!/^https:\/\/(?:www\.)?rami-levy\.co\.il$/u.test(origin.origin)) continue;
    for (const entry of origin.localStorage) {
      if (entry.name !== 'ramilevy') continue;
      try {
        const parsed = JSON.parse(entry.value);
        delete parsed.menu;
        if (parsed.cart && typeof parsed.cart === 'object') delete parsed.cart.items;
        entry.value = JSON.stringify(parsed);
      } catch {
        // Keep the entry as it is.
      }
    }
  }
  return state;
}

export async function captureState(context: BrowserContext): Promise<StoreState> {
  return stripRamiLevyCache(await context.storageState());
}

/**
 * Run `task` in a fresh context for one customer and store, one task per customer and store at a
 * time, and at most SMARTCART_STORE_BROWSERS tasks on the server. Returns the context's final state.
 */
export function withStoreContext<T>(
  key: string,
  state: StoreState | undefined,
  task: (page: Page, context: BrowserContext) => Promise<T>,
  timeoutMs?: number
): Promise<{ result: T; state: StoreState }> {
  const run = async () => {
    const context = await newStoreContext(state);
    try {
      const page = await newStorePage(context);
      const result = await withDeadline(task(page, context), timeoutMs);
      return { result, state: await captureState(context) };
    } finally {
      // Closing the context also stops a task that ran past its deadline.
      await context.close().catch(() => {});
    }
  };
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => limiter().run(run));
  locks.set(key, next);
  next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => {});
  return next;
}

/** Keep a login context open while the customer reads an SMS code. Closed after five minutes. */
let startingLogins = 0;

export async function holdPendingLogin(key: string, account: string, start: (page: Page) => Promise<boolean>): Promise<{ pending: true } | { pending: false; state: StoreState }> {
  await dropPendingLogin(key);
  if (pendingLogins.size + startingLogins >= MAX_PENDING_LOGINS) throw new StoreError('Too many logins are waiting for codes right now. Try again in a few minutes.', 'STORE_BUSY');
  startingLogins++;
  let context: BrowserContext | undefined;
  let pending = false;
  try {
    context = await newStoreContext();
    const page = await newStorePage(context);
    const codeSent = await withDeadline(limiter().run(() => start(page)));
    if (!codeSent) return { pending: false, state: await captureState(context) };
    const timer = setTimeout(() => { void dropPendingLogin(key); }, PENDING_LOGIN_TTL_MS);
    timer.unref?.();
    pendingLogins.set(key, { context, page, account, timer, attempts: 0 });
    pending = true;
    return { pending: true };
  } finally {
    startingLogins--;
    if (!pending) await context?.close().catch(() => {});
  }
}

/** Finish a pending login and return the signed-in state. A wrong code keeps the login open for another try. */
export async function finishPendingLogin(key: string, finish: (page: Page) => Promise<void>): Promise<{ state: StoreState; account: string }> {
  const pending = pendingLogins.get(key);
  if (!pending) throw new StoreError('The code request expired. Ask for a new code.', 'STORE_CODE_EXPIRED');
  if (++pending.attempts > 5) {
    await dropPendingLogin(key);
    throw new StoreError('Too many code attempts. Request a new code.', 'STORE_CODE_EXPIRED');
  }
  try {
    await withDeadline(limiter().run(() => finish(pending.page)));
    const state = await captureState(pending.context);
    await dropPendingLogin(key);
    return { state, account: pending.account };
  } catch (error) {
    if (error instanceof StoreError && error.code === 'STORE_CODE_REJECTED' && !pending.page.isClosed()) throw error;
    await dropPendingLogin(key);
    throw error;
  }
}

export async function dropPendingLogin(key: string): Promise<void> {
  const pending = pendingLogins.get(key);
  if (!pending) return;
  pendingLogins.delete(key);
  clearTimeout(pending.timer);
  await pending.context.close().catch(() => {});
}
