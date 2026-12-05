import { platform } from 'node:os';
import type { Browser, BrowserContext, Page } from 'playwright';
import { getCheckoutConfig } from '@/lib/env';
import type { StoreRetailer } from '@/lib/checkout/types';
import { StoreError } from '@/lib/checkout/types';
import { createLimiter, type Limiter } from '@/lib/shopping/limiter';

// The server fills customers' store carts with one hidden Chromium. Every customer gets a fresh,
// isolated browser context loaded with their own saved store login, so customers never share
// cookies. Customers use any device: they only open the store's cart link afterwards.
// The registries live on globalThis to survive dev hot reloads. Serverless SMS verification
// signals the original browser through a short-lived MongoDB challenge.

/** The browser's saved cookies and storage (Playwright storageState). */
export type StoreState = Awaited<ReturnType<BrowserContext['storageState']>>;

interface PendingLogin {
  context: BrowserContext;
  page: Page;
  account: string;
  timer: NodeJS.Timeout;
}

const PENDING_LOGIN_TTL_MS = 5 * 60 * 1000;
/** Longest a login or cart fill may take; afterwards its context is closed so nothing waits forever. */
const STORE_TASK_TIMEOUT_MS = 120_000;

function withDeadline<T>(task: Promise<T>, timeoutMs = STORE_TASK_TIMEOUT_MS): Promise<T> {
  task.catch(() => {}); // A task stopped by the deadline rejects later; that rejection is expected.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StoreError('The store took too long to answer. Try again in a minute.', 'STORE_TRANSFER_FAILED')), timeoutMs);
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

/**
 * Store websites block many cloud-hosting addresses (Rami Levy answers 403 to Vercel). With
 * SMARTCART_STORE_PROXY=http://user:pass@host:port the store browser goes out through that proxy.
 */
export function storeProxy(value = process.env.SMARTCART_STORE_PROXY): { server: string; username?: string; password?: string } | undefined {
  if (!value?.trim()) return undefined;
  const url = new URL(value.trim());
  const username = decodeURIComponent(url.username) || undefined;
  const password = decodeURIComponent(url.password) || undefined;
  return { server: `${url.protocol}//${url.host}`, ...(username ? { username } : {}), ...(password ? { password } : {}) };
}

async function launchBrowser(): Promise<Browser> {
  const { chromium } = await import('playwright');
  const proxy = storeProxy();
  if (process.env.VERCEL === '1' && platform() === 'linux') {
    const { default: packaged } = await import('@sparticuz/chromium');
    return chromium.launch({ headless: true, executablePath: await packaged.executablePath(), args: packaged.args, proxy });
  }
  return chromium.launch({ headless: true, proxy });
}

async function getBrowser(): Promise<Browser> {
  let pending = globalStore.__smartcartStoreBrowser;
  if (!pending) {
    pending = launchBrowser();
    globalStore.__smartcartStoreBrowser = pending;
    pending.then(
      browser => browser.on('disconnected', () => { globalStore.__smartcartStoreBrowser = undefined; }),
      () => { globalStore.__smartcartStoreBrowser = undefined; }
    );
  }
  return pending;
}

function limiter(): Limiter {
  return (globalStore.__smartcartStoreLimiter ??= createLimiter(getCheckoutConfig().maxBrowsers));
}

/** A normal desktop Chrome identity: the stores treat "HeadlessChrome" visitors differently. */
async function newStoreContext(state?: StoreState): Promise<BrowserContext> {
  const browser = await getBrowser();
  const major = browser.version().split('.')[0];
  const context = await browser.newContext({
    storageState: state ? stripRamiLevyCache(state) : undefined,
    locale: 'he-IL',
    timezoneId: 'Asia/Jerusalem',
    viewport: { width: 1400, height: 900 },
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
  });
  context.setDefaultTimeout(20_000);
  return context;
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
      const page = await context.newPage();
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
export async function holdPendingLogin(key: string, account: string, start: (page: Page) => Promise<boolean>): Promise<boolean> {
  await dropPendingLogin(key);
  if (pendingLogins.size >= MAX_PENDING_LOGINS) throw new StoreError('Too many logins are waiting for codes right now. Try again in a few minutes.', 'STORE_BUSY');
  const context = await newStoreContext();
  try {
    const page = await context.newPage();
    const codeSent = await withDeadline(start(page));
    if (!codeSent) {
      await context.close();
      return false;
    }
    const timer = setTimeout(() => { void dropPendingLogin(key); }, PENDING_LOGIN_TTL_MS);
    timer.unref?.();
    pendingLogins.set(key, { context, page, account, timer });
    return true;
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

/** Finish a pending login and return the signed-in state. A wrong code keeps the login open for another try. */
export async function finishPendingLogin(key: string, finish: (page: Page) => Promise<void>): Promise<{ state: StoreState; account: string }> {
  const pending = pendingLogins.get(key);
  if (!pending) throw new StoreError('The code request expired. Ask for a new code.', 'STORE_LOGIN_FAILED');
  await withDeadline(finish(pending.page));
  const state = await captureState(pending.context);
  await dropPendingLogin(key);
  return { state, account: pending.account };
}

export function hasPendingLogin(key: string): boolean {
  return pendingLogins.has(key);
}

async function dropPendingLogin(key: string): Promise<void> {
  const pending = pendingLogins.get(key);
  if (!pending) return;
  pendingLogins.delete(key);
  clearTimeout(pending.timer);
  await pending.context.close().catch(() => {});
}
