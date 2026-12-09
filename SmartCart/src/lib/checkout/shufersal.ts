import type { Page } from 'playwright';
import { existingProducts, StoreError, type ManagedItems, type ProductLink, type StoreTransferOptions, type StoreTransferOutcome } from '@/lib/checkout/types';

const BASE = 'https://www.shufersal.co.il/online/he';

// How this works (checked against the live site, 2026-11-25):
// - /cart/add answers 200 with the mini-cart HTML even when nothing was added, so a status code
//   proves nothing. The cart is read back instead.
// - /cart/load returns the mini-cart; every line is
//   <article data-product-code="P_…" data-entry-number="…" data-entry-qty="…">.
// - /cart/update?entryNumber=…&qty=… sets the quantity of an existing line; qty=0 removes it, and
//   the lines after it are renumbered, so removals run last, from the highest entry number down.
// - The cart belongs to the Shufersal account, so the customer sees it on any device once signed in.
// Online codes are resolved beforehand (links.ts). Functions passed to page.evaluate run in the
// browser and cannot call helpers from this file.

/** Log in with the customer's Shufersal email and password. The password is used once and never stored. */
export async function loginShufersal(page: Page, username: string, password: string): Promise<void> {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  const usernameInput = page.locator('#j_username');
  const visible = await usernameInput.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
  if (!visible) throw new StoreError('The Shufersal login page did not load. Try again in a minute.', 'STORE_LOGIN_FAILED');
  await usernameInput.fill(username);
  const passwordInput = page.locator('input[name="j_password"]');
  await passwordInput.fill(password);
  const form = passwordInput.locator('xpath=ancestor::form[1]');
  const remember = form.locator('input[type="checkbox"][name*="remember" i]').first();
  if (await remember.isVisible()) await remember.check();
  await form.locator('button[type="submit"]').click();
  await page.waitForURL(url => !url.pathname.includes('/login'), { timeout: 20_000 }).catch(() => {});
  if (new URL(page.url()).pathname.includes('/login')) {
    throw new StoreError('Shufersal did not accept this email and password.', 'STORE_LOGIN_FAILED');
  }
}

export async function requireShufersalAccount(page: Page): Promise<void> {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 8_000 });
  const signedIn = await page.evaluate(() => /\/logout/u.test(document.body.innerHTML)).catch(() => false) ||
    await page.waitForFunction(() => /\/logout/u.test(document.body.innerHTML), null, { timeout: 5_000 }).then(() => true, () => false);
  if (!signedIn) throw new StoreError('Your Shufersal login has expired. Log in again.', 'STORE_NOT_LOGGED_IN');
}

type CartLines = Record<string, { entryNumber: string; quantity: number }>;

/** The cart as Shufersal holds it: online code -> entry number and quantity. */
async function readCart(page: Page): Promise<CartLines> {
  return page.evaluate(async () => {
    const response = await fetch('/online/he/cart/load?restoreCart=true', { credentials: 'include', signal: AbortSignal.timeout(20_000), headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    if (!response.ok || new URL(response.url).pathname.endsWith('/login')) throw new Error('Could not read the Shufersal account cart.');
    const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
    const lines: Record<string, { entryNumber: string; quantity: number }> = {};
    for (const entry of doc.querySelectorAll('article[data-product-code][data-entry-number]')) {
      const code = entry.getAttribute('data-product-code') ?? '';
      lines[code] = { entryNumber: entry.getAttribute('data-entry-number') ?? '', quantity: Number(entry.getAttribute('data-entry-qty')) || 0 };
    }
    return lines;
  });
}

/** Add a product, or set the quantity of a line that is already in the cart. */
async function setQuantity(page: Page, code: string, quantity: number, existing: { entryNumber: string } | undefined): Promise<void> {
  await page.evaluate(async ({ code, quantity, entryNumber }) => {
    const csrfToken = document.querySelector<HTMLMetaElement>('meta[name="_csrf"]')?.content;
    const csrfHeader = document.querySelector<HTMLMetaElement>('meta[name="_csrf_header"]')?.content || 'CSRFToken';
    const headers: Record<string, string> = { Accept: 'text/html, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' };
    if (csrfToken) headers[csrfHeader] = csrfToken;
    if (entryNumber !== null) {
      await fetch(`/online/he/cart/update?entryNumber=${encodeURIComponent(entryNumber)}&qty=${quantity}&sellingMethod=BY_UNIT`, {
        method: 'POST',
        credentials: 'include', signal: AbortSignal.timeout(20_000),
        headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: `quantity=${quantity}`
      });
      return;
    }
    await fetch('/online/he/cart/add?cartContext%5BopenFrom%5D=SEARCH&cartContext%5BrecommendationType%5D=REGULAR', {
      method: 'POST',
      credentials: 'include', signal: AbortSignal.timeout(20_000),
      headers: { ...headers, 'Content-Type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({
        affiliateCode: '',
        comment: '',
        frontQuantity: String(quantity),
        productCode: code,
        productCodePost: code,
        qty: String(quantity),
        sellingMethod: 'BY_UNIT'
      })
    });
  }, { code, quantity, entryNumber: existing?.entryNumber ?? null });
}

/**
 * Give every basket product exactly the basket's quantity in the customer's Shufersal cart, and
 * confirm each line by reading the cart back. Products an earlier transfer set (`managed`) that the
 * basket no longer has are removed, unless the customer changed their quantity; other products stay,
 * and so do barcodes in `keep` (another order of the same basket sends them to Shufersal).
 */
export async function transferToShufersal(
  page: Page, products: ProductLink[], options: StoreTransferOptions = {}
): Promise<StoreTransferOutcome> {
  const { managed = {}, keep = [] } = options;
  // Any Shufersal page carries the session cookies and the CSRF meta tags the endpoints need.
  await requireShufersalAccount(page);
  const blocked = products.flatMap(({ onlineCode, availableOnline: _available, stock, lookupFailed: _lookupFailed, purchaseLimit, ...line }) => {
    if (onlineCode && stock === 'inStock' && (purchaseLimit === undefined || line.packageCount <= purchaseLimit)) return [];
    return [{ ...line, status: stock === 'outOfStock' ? 'NOT_FOUND_ONLINE' as const : 'STOCK_UNCONFIRMED' as const,
      detail: 'Shufersal did not confirm availability for the requested quantity.' }];
  });
  if (blocked.length) return { lines: blocked, managed, removed: 0, keptExisting: options.keptExisting ?? [], existing: null };

  const before = await readCart(page);
  const kept = new Set(products.map(product => product.onlineCode).filter((code): code is string => Boolean(code)));
  const keptCodes = new Set(keep);
  const staleCodes = Object.entries(managed)
    .filter(([code, entry]) => !kept.has(code) && !keptCodes.has(entry.productCode) && before[code]?.quantity === entry.quantity)
    .map(([code]) => code);
  // The rest of the cart is the customer's own: ask once whether to keep it or replace it with the basket.
  const ownedBySmartCart = new Set([...kept, ...staleCodes, ...Object.entries(managed)
    .filter(([, entry]) => keptCodes.has(entry.productCode)).map(([code]) => code)]);
  const existing = existingProducts(Object.keys(before), ownedBySmartCart, options);
  if (existing.ask) return { lines: [], managed, removed: 0, keptExisting: existing.keptExisting, existing: existing.ask };
  staleCodes.push(...existing.remove);

  await options.beforeWrite?.();
  const failedWrites = new Set<string>();
  for (const product of products) {
    const code = product.onlineCode;
    if (!code || before[code]?.quantity === product.packageCount) continue;
    try {
      await setQuantity(page, code, product.packageCount, before[code]);
    } catch {
      failedWrites.add(code);
    }
  }

  // Adding lines can renumber entries, so removals use a fresh read.
  const current = await readCart(page);
  const stale = staleCodes.filter(code => current[code])
    .map(code => ({ code, entry: current[code]! }))
    .sort((a, b) => Number(b.entry.entryNumber) - Number(a.entry.entryNumber));
  for (const { code, entry } of stale) await setQuantity(page, code, 0, entry).catch(() => {});

  const after = stale.length ? await readCart(page) : current;
  const removed = stale.filter(({ code }) => !after[code]).map(({ code }) => code);
  // Still remember what could not be removed (the next transfer tries again) and what another order keeps.
  const nextManaged: ManagedItems = Object.fromEntries(Object.entries(managed).filter(([code, entry]) =>
    stale.some(line => line.code === code && after[code]) || (!kept.has(code) && keptCodes.has(entry.productCode))));
  for (const { onlineCode, packageCount, productCode } of products) {
    if (onlineCode && productCode && after[onlineCode]?.quantity === packageCount) nextManaged[onlineCode] = { quantity: packageCount, productCode };
  }
  const lines = products.map(product => {
    const { onlineCode, availableOnline: _available, stock: _stock, lookupFailed: _lookupFailed, purchaseLimit: _limit, ...line } = product;
    if (!onlineCode) return { ...line, status: 'NOT_FOUND_ONLINE' as const, detail: 'Not sold on Shufersal Online' };
    const quantity = after[onlineCode]?.quantity ?? 0;
    if (quantity === line.packageCount) return { ...line, status: 'ADDED' as const, detail: null };
    const detail = failedWrites.has(onlineCode)
      ? `Shufersal did not confirm the update. Its cart shows ${quantity} of ${line.packageCount} requested packages.`
      : `Shufersal saved ${quantity} of ${line.packageCount} requested packages.`;
    return { ...line, status: 'FAILED' as const, detail, savedQuantity: quantity };
  });
  return { lines, managed: nextManaged, removed: removed.length, keptExisting: existing.keptExisting, existing: null };
}
