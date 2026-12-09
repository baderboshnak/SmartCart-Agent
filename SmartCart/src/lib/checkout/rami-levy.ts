import type { Page, Response } from 'playwright';
import { ramiLevySearchUrl } from '@/lib/checkout/links';
import { ramiLevyOnlineStock } from '@/lib/checkout/stock';
import { existingProducts, StoreError, type ManagedItems, type StoreTransferOptions, type StoreTransferOutcome, type TransferLine } from '@/lib/checkout/types';

const HOME = 'https://www.rami-levy.co.il/he';

// How this works (checked against the live site, 2026-11-25):
// - The site's native cart service sends the complete basket in one request using the active
//   customer session. Use the saved account basket as the basis for that request.
// - POST /api/catalog { store, items: "barcode,barcode", itemsBy: "barcode" } returns only the
//   items the online store sells, with Rami Levy's own item ids.
// - The site's customer profile restores the account basket from data.cart.items.
//   A cart pricing response can also succeed for guests, so use the profile to verify account saves.
// Functions passed to page.evaluate run in the browser and cannot call helpers from this file.

const stripZeros = (code: string) => code.replace(/^0+/u, '');

async function waitForSite(page: Page): Promise<void> {
  if (!page.url().startsWith(HOME)) await page.goto(HOME, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean((window as unknown as { $nuxt?: { $store?: unknown } }).$nuxt?.$store), null, { timeout: 30_000 });
}

// Right after loading, the site reloads itself once (it restores the account and branch), and the
// reload cancels every request in flight: a call made then fails with "Failed to fetch" or loses
// its page. Such a call is retried once the page has loaded again. The cart write sends the whole
// basket with exact quantities, so sending it again is safe.
const INTERRUPTED = /Failed to fetch|Execution context was destroyed|navigat|Target (?:page|closed)|NetworkError|aborted/iu;

async function settled<T>(page: Page, task: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= 4 || !INTERRUPTED.test(error instanceof Error ? error.message : String(error))) throw error;
      await page.waitForTimeout(1_000 * attempt);
      await page.waitForLoadState('load').catch(() => {});
      await waitForSite(page);
    }
  }
}

async function isLoggedIn(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const store = (window as unknown as { $nuxt?: { $store?: { getters: Record<string, unknown> } } }).$nuxt?.$store;
    return Boolean(store?.getters['authuser/loggedInUser']);
  });
}

// The login dialog has only an email field (type="email"); the code goes to the phone number saved
// on that Rami Levy account. Inputs on the page before "send code" are marked, so the code boxes are
// the inputs that appear afterwards (the header search box is never mistaken for one).
const MARK_EXISTING_INPUTS = () => {
  document.querySelectorAll('input').forEach(input => { input.dataset.scBefore = '1'; });
  const dialog = document.querySelector('#email')?.closest('[role="dialog"], .modal, .modal-dialog, .modal-content');
  if (dialog) (dialog as HTMLElement).dataset.scLogin = '1';
};
const NEW_INPUTS = 'input:not([data-sc-before]):not([type="radio"]):not([type="checkbox"]):not([type="hidden"])';

function verificationInputs(page: Page) {
  return page.locator('[data-sc-login]').locator(NEW_INPUTS)
    .or(page.locator('input[autocomplete="one-time-code"]')).filter({ visible: true });
}

/** Error text the login dialog shows (wrong email, reCAPTCHA, wrong code…). */
async function dialogError(page: Page): Promise<string> {
  return page.evaluate(() => [...(document.querySelector('[data-sc-login]') ?? document).querySelectorAll<HTMLElement>('.text-danger, .grecaptcha-error, .invalid-feedback')]
    .filter(element => element.offsetParent)
    .map(element => element.innerText.trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 200)).catch(() => '');
}

/** Step 1 of the login: ask Rami Levy to text a verification code. Returns false when already signed in. */
export async function startRamiLevyLogin(page: Page, email: string): Promise<boolean> {
  let step = 'loading the sign-in page';
  try {
    const response = await page.goto(HOME, { waitUntil: 'commit' });
    if (response?.status() === 403) {
      throw new StoreError('Rami Levy refused access to the sign-in page from the SmartCart server.', 'STORE_ACCESS_DENIED');
    }
    if (response && !response.ok()) {
      throw new StoreError(`Rami Levy returned HTTP ${response.status()} while loading sign-in.`, 'STORE_LOGIN_UNAVAILABLE');
    }
    if (await isLoggedIn(page).catch(() => false)) return false;
    step = 'opening the sign-in form';
    await page.locator('#login-user').click();
    await page.locator('#email').fill(email);
    step = 'selecting SMS verification';
    await page.getByText('הודעת SMS', { exact: true }).click();
    await page.evaluate(MARK_EXISTING_INPUTS);
    step = 'submitting the SMS request';
    await page.getByText('שלח קוד אימות', { exact: true }).click();
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError(`SmartCart could not finish ${step} at Rami Levy.`, 'STORE_LOGIN_UNAVAILABLE');
  }

  // Only report "code sent" when the site actually moved on to the code step.
  const codeBoxes = verificationInputs(page);
  for (let waited = 0; waited < 20_000; waited += 500) {
    await page.waitForTimeout(500);
    if (await isLoggedIn(page).catch(() => false)) return false;
    if (await codeBoxes.count()) return true;
    const error = await dialogError(page);
    if (error) throw new StoreError(`Rami Levy: ${error}`, 'STORE_LOGIN_FAILED');
  }
  throw new StoreError('Rami Levy did not confirm sending an SMS code.', 'STORE_LOGIN_UNAVAILABLE');
}

/** Step 2 of the login: type the SMS code and confirm. */
export async function completeRamiLevyLogin(page: Page, code: string): Promise<void> {
  const marked = page.locator('[data-sc-login]');
  const dialog = (await marked.count()) ? marked.first() : page.locator('body');
  const boxes = verificationInputs(page);
  await boxes.first().waitFor({ state: 'visible', timeout: 15_000 });
  const count = await boxes.count();
  const describe = await boxes.evaluateAll(inputs => inputs.map(input => {
    const element = input as HTMLInputElement;
    return `${element.type}/max=${element.maxLength}/ac=${element.autocomplete}/im=${element.inputMode}/name=${element.name}/id=${element.id}`;
  }).join(' ; '));

  // Type the code the way a person does: OTP widgets move focus box to box on each key.
  for (let i = 0; i < count; i++) await boxes.nth(i).fill('').catch(() => {});
  await boxes.first().click();
  await page.keyboard.type(code, { delay: 90 });
  const typed = async () => (await boxes.evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value))).join('');
  if ((await typed()) !== code) {
    // Fallback: one box takes the whole code; otherwise single-character boxes take one digit each.
    const single = await boxes.evaluateAll(inputs => inputs.findIndex(input => (input as HTMLInputElement).maxLength !== 1));
    for (let i = 0; i < count; i++) await boxes.nth(i).fill('').catch(() => {});
    if (single >= 0) await boxes.nth(single).fill(code);
    else for (let i = 0; i < Math.min(code.length, count); i++) await boxes.nth(i).fill(code[i]!);
  }
  const entered = await typed();

  const verifyCalls: string[] = [];
  const onResponse = (response: Response) => {
    if (response.request().method() !== 'GET' && response.url().includes('rami-levy.co.il/api')) verifyCalls.push(`${response.status()} ${new URL(response.url()).pathname}`);
  };
  page.on('response', onResponse);
  try {
    let clicked = false;
    for (const text of ['אמת קוד', 'אישור', 'אמת', 'אימות', 'המשך', 'התחבר', 'כניסה', 'שליחה']) {
      const button = dialog.locator('button, [type="submit"], [role="button"]').filter({ hasText: new RegExp(`^\\s*${text}\\s*$`, 'u') }).first();
      if (await button.isVisible().catch(() => false)) {
        await button.click();
        clicked = true;
        break;
      }
    }
    if (!clicked) await page.keyboard.press('Enter');

    for (let waited = 0; waited < 20_000; waited += 1_000) {
      await page.waitForTimeout(1_000);
      if (await isLoggedIn(page).catch(() => false)) return;
    }
  } finally {
    page.off('response', onResponse);
  }
  const error = await dialogError(page);
  // Diagnostics only: the shape of the code boxes and the site's answers, never the code itself.
  console.warn('[checkout] Rami Levy code rejected', { boxes: describe, enteredLength: entered.length, matched: entered === code, calls: verifyCalls });
  throw new StoreError(error ? `Rami Levy: ${error}` : 'Rami Levy did not accept this code. Check it and try again.', 'STORE_LOGIN_FAILED');
}

/**
 * Update the account's current basket and verify the quantities saved by the retailer.
 * `managed` holds the item ids and quantities SmartCart set in an earlier transfer: those that are
 * no longer in the basket are removed, unless the customer changed their quantity on the site.
 * `keep` lists barcodes another order of the same basket sends to this retailer: those stay.
 */
export async function transferToRamiLevy(
  page: Page, lines: TransferLine[], fallbackStore: number, options: StoreTransferOptions = {}
): Promise<StoreTransferOutcome> {
  const { managed = {}, keep = [] } = options;
  const wanted: Record<string, number> = Object.create(null);
  for (const line of lines) {
    const barcode = stripZeros(line.productCode);
    wanted[barcode] = (wanted[barcode] ?? 0) + line.packageCount;
  }
  const { stock, ids, store } = await checkRamiLevyStock(page, Object.keys(wanted), fallbackStore);
  const blocked = lines.flatMap(line => {
    const availability = stock.get(stripZeros(line.productCode));
    if (availability === 'inStock') return [];
    return [{
      ...line, url: ramiLevySearchUrl(line.name),
      status: availability === 'outOfStock' ? 'NOT_FOUND_ONLINE' as const : 'STOCK_UNCONFIRMED' as const,
      detail: 'The retailer did not confirm availability for this delivery branch.'
    }];
  });
  if (blocked.length) return { lines: blocked, managed, removed: 0, keptExisting: options.keptExisting ?? [], existing: null };

  const original = await readAccountCart(page);
  if (!original) {
    if (!(await isLoggedIn(page))) throw new StoreError('Your Rami Levy login has expired. Link it again to fill your cart.', 'STORE_NOT_LOGGED_IN');
    throw new StoreError('Rami Levy did not return your saved cart. Try filling it again in a moment.', 'STORE_TRANSFER_FAILED');
  }

  // Keep unrelated items in the account cart unless the customer chooses to replace them.
  const kept = new Set(ids.values());
  const keptCodes = new Set(keep.map(stripZeros));
  const stale = Object.entries(managed)
    .filter(([id, entry]) => !kept.has(id) && !keptCodes.has(stripZeros(entry.productCode)) && original.get(id) === entry.quantity)
    .map(([id]) => id);
  const ownedBySmartCart = new Set([...kept, ...stale, ...Object.entries(managed)
    .filter(([, entry]) => keptCodes.has(stripZeros(entry.productCode))).map(([id]) => id)]);
  const existing = existingProducts(original.keys(), ownedBySmartCart, options);
  if (existing.ask) return { lines: [], managed, removed: 0, keptExisting: existing.keptExisting, existing: existing.ask };
  stale.push(...existing.remove);
  const quantities = new Map(original);
  for (const id of stale) quantities.delete(id);
  for (const [barcode, id] of ids) quantities.set(id, wanted[barcode]!);
  const needsWrite = stale.length > 0 || [...ids].some(([barcode, id]) => original.get(id) !== wanted[barcode]);
  if (needsWrite) await options.beforeWrite?.();
  const submitted = needsWrite ? await writeAccountCart(page, store, quantities) : new Map<string, number>();

  const confirmed = (cart: Map<string, number> | null) =>
    [...ids].every(([barcode, id]) => cart?.get(id) === wanted[barcode]) && stale.every(id => cart && !cart.has(id));
  let saved: Map<string, number> | null = needsWrite ? null : original;
  for (let attempt = 0; needsWrite && attempt < 4; attempt++) {
    if (attempt) await page.waitForTimeout(800);
    saved = await readAccountCart(page) ?? saved;
    if (confirmed(saved)) break;
  }
  if (!(await isLoggedIn(page))) throw new StoreError('Your Rami Levy login has expired. Link it again to fill your cart.', 'STORE_NOT_LOGGED_IN');

  const removed = saved ? stale.filter(id => !saved!.has(id)) : [];
  const nextManaged: ManagedItems = Object.fromEntries(Object.entries(managed).filter(([id, entry]) =>
    (stale.includes(id) && !removed.includes(id)) || (!kept.has(id) && keptCodes.has(stripZeros(entry.productCode)))));
  for (const [barcode, id] of ids) {
    const quantity = saved?.get(id) ?? submitted.get(id);
    if (quantity === wanted[barcode]) nextManaged[id] = { quantity, productCode: barcode };
  }
  const result = lines.map(line => {
    const barcode = stripZeros(line.productCode);
    const id = ids.get(barcode)!;
    const url = ramiLevySearchUrl(line.productCode);
    const expected = wanted[barcode]!;
    const quantity = saved?.get(id) ?? 0;
    if (quantity === expected) return { ...line, url, status: 'ADDED' as const, detail: null };
    const detail = saved
      ? `Rami Levy saved ${quantity} of ${expected} requested packages.`
      : 'Rami Levy has not confirmed the quantity in your account cart.';
    return { ...line, url, status: submitted.get(id) === expected ? 'SENT_UNCONFIRMED' as const : 'FAILED' as const, detail,
      ...(saved ? { savedQuantity: quantity } : {}) };
  });
  return { lines: result, managed: nextManaged, removed: removed.length, keptExisting: existing.keptExisting, existing: null };
}

/** Read catalog availability in the connected customer's delivery branch without writing a cart. */
export async function checkRamiLevyStock(page: Page, barcodes: string[], fallbackStore: number) {
  await waitForSite(page);
  const restored = await page.waitForFunction(() => Boolean((window as unknown as {
    $nuxt?: { $store?: { getters: Record<string, unknown> } }
  }).$nuxt?.$store?.getters['authuser/loggedInUser']), null, { timeout: 10_000 }).then(() => true, () => false);
  if (!restored) throw new StoreError('Log in to Rami Levy first.', 'STORE_NOT_LOGGED_IN');

  // Let the site's own reload after start-up pass before calling its API.
  await page.waitForLoadState('load').catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
  await waitForSite(page);

  const { found, store } = await settled(page, () => page.evaluate(async ({ barcodes, fallbackStore }) => {
    const nuxt = (window as unknown as { $nuxt: { $store: { state: { cart: { storeId: number | null } } } } }).$nuxt;
    const selected = Number(nuxt.$store.state.cart.storeId);
    const hasSelected = Number.isInteger(selected) && selected > 0;
    const store = hasSelected ? selected : fallbackStore;
    // Only removals: nothing to look up.
    if (!barcodes.length || !hasSelected) return { found: [] as Array<[string, { id: string; branches: unknown }]>, store };
    const response = await fetch('/api/catalog', {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(6_000),
      headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Locale: 'he' },
      body: JSON.stringify({ store, items: barcodes.join(','), itemsBy: 'barcode', size: barcodes.length + 20 })
    });
    if (!response.ok) throw new Error(`Rami Levy catalog lookup failed (HTTP ${response.status}).`);
    const data = await response.json();
    const found = new Map<string, { id: string; branches: unknown }>();
    for (const item of (data?.data ?? []) as Array<{ id: number; barcode: number | string; available_in?: unknown; prop?: { by_kilo?: number | boolean | string } }>) {
      const barcode = String(item.barcode).replace(/^0+/u, '');
      if (!barcodes.includes(barcode) || Number(item.prop?.by_kilo) > 0 || found.has(barcode)) continue;
      found.set(barcode, { id: String(item.id), branches: item.available_in });
    }
    return { found: [...found], store };
  }, { barcodes, fallbackStore }));

  const stock = new Map(found.map(([barcode, offer]) => [barcode, ramiLevyOnlineStock(offer.branches, store)]));
  const ids = new Map(found.flatMap(([barcode, offer]) => stock.get(barcode) === 'inStock' ? [[barcode, offer.id] as const] : []));
  return { stock, ids, store };
}

/** The retailer expects one write containing the whole cart, including unrelated items. */
async function writeAccountCart(page: Page, store: number, quantities: Map<string, number>): Promise<Map<string, number>> {
  const items = [...quantities].map(([id, amount]) => ({ C: id, Quantity: String(amount) }));
  const receipt = await settled(page, () => page.evaluate(async ({ store, items }) => {
    type Receipt = { data?: { status?: number | string; items?: Array<{ id: number | string; quantity: number | string; is_delivery?: boolean }> } };
    const nuxt = (window as unknown as { $nuxt: {
      $store: { getters: Record<string, unknown> };
      $api: { cart: { addLineToCart(store: number, club: unknown, items: Array<{ C: string; Quantity: string }>, cancelToken: undefined, supplyAt: string): Promise<Receipt | undefined> } };
    } }).$nuxt;
    const { getters } = nuxt.$store;
    if (!getters['authuser/isAuthenticated']) return [];
    const selectedSupply = new Date((getters['checkout/getSupplyDate'] as string | number | null) || Date.now());
    const supply = Number.isFinite(selectedSupply.getTime()) ? selectedSupply : new Date();
    const reply = await nuxt.$api.cart.addLineToCart(
      store, getters['checkout/getSelectClubCard'] ?? 0, items, undefined, supply.toISOString()
    );
    if (Number(reply?.data?.status) !== 200 || !Array.isArray(reply?.data?.items)) return [];
    return reply.data.items.filter(item => !item.is_delivery).map((item): [string, number] => [String(item.id), Number(item.quantity)]);
  }, { store, items }));
  return new Map(receipt);
}

/** Read only item IDs and quantities from the same authenticated customer profile used on login. */
async function readAccountCart(page: Page): Promise<Map<string, number> | null> {
  const items = await settled(page, () => page.evaluate(async () => {
    type Profile = { data?: { user?: unknown; cart?: { items?: Record<string, unknown> } | null } };
    const nuxt = (window as unknown as { $nuxt?: {
      $store: { getters: Record<string, unknown> };
      $api?: { club?: { customer?: { show(): Promise<Profile> } } };
    } }).$nuxt;
    const customer = nuxt?.$api?.club?.customer;
    if (!nuxt?.$store.getters['authuser/isAuthenticated'] || !customer) return null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 6_000); });
      const profile = await Promise.race([customer.show(), timeout]);
      if (!profile?.data?.user) return null;
      const saved = profile.data.cart?.items ?? {};
      // An empty cart comes back as [] (an empty PHP array), a filled one as { id: quantity }.
      if (Array.isArray(saved)) return saved.length ? null : [];
      if (typeof saved !== 'object') return null;
      const entries = Object.entries(saved).map(([id, quantity]): [string, number] => [id, Number(quantity)]);
      if (entries.some(([id, quantity]) => !/^\d+$/u.test(id) || !Number.isFinite(quantity) || quantity < 0)) return null;
      return entries.filter(([, quantity]) => quantity > 0);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })).catch(() => null);
  return items === null ? null : new Map(items);
}
