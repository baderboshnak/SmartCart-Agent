import type { ProductLink, StoreRetailer, TransferLine } from '@/lib/checkout/types';
import { StoreError } from '@/lib/checkout/types';

// Product links on the stores' own websites, resolved with plain HTTP (no browser), so they work on
// every host and every device. Checked against the live sites on 2026-11-25:
// - Shufersal: /online/he/p/<code> answers 200/301 for a product sold online and 404 otherwise. The
//   code is "P_" + barcode, or for many Israeli barcodes the barcode without "729" and leading zeros
//   (7290000042015 -> P_42015).
// - Rami Levy: POST /api/catalog { store, items: "b1,b2", itemsBy: "barcode" } returns the items that
//   online store sells; /he/online/search?q=<barcode> shows the product.

const SHUFERSAL = 'https://www.shufersal.co.il/online/he';
const RAMI_LEVY = 'https://www.rami-levy.co.il';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const SHUFERSAL_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 15_000;

type FetchLike = typeof fetch;

const globalStore = globalThis as typeof globalThis & { __smartcartShufersalCodes?: Map<string, { code: string | null; at: number }> };
const shufersalCodes = (globalStore.__smartcartShufersalCodes ??= new Map());

/** Shufersal online code candidates for a price-list barcode, most likely first. */
export function shufersalCodeCandidates(productCode: string): string[] {
  if (productCode.startsWith('P_')) return [productCode];
  const candidates = [`P_${productCode}`];
  if (productCode.startsWith('729')) {
    const short = productCode.slice(3).replace(/^0+/u, '');
    if (short && short !== productCode) candidates.push(`P_${short}`);
  }
  return candidates;
}

export const shufersalProductUrl = (code: string) => `${SHUFERSAL}/p/${code}`;
export const shufersalSearchUrl = (text: string) => `${SHUFERSAL}/search?text=${encodeURIComponent(text)}`;
export const ramiLevySearchUrl = (text: string) => `${RAMI_LEVY}/he/online/search?q=${encodeURIComponent(text)}`;

/** Rami Levy's basket importer takes retail barcodes and package counts and replaces its current cart. */
export function ramiLevyBasketUrl(products: ReadonlyArray<{ productCode: string | null; packageCount: number }>): string | null {
  const quantities = new Map<string, number>();
  for (const { productCode, packageCount } of products) {
    const barcode = productCode?.replace(/^0+/u, '');
    if (!barcode || !/^\d+$/u.test(barcode) || !Number.isSafeInteger(packageCount) || packageCount < 1) return null;
    const quantity = (quantities.get(barcode) ?? 0) + packageCount;
    if (!Number.isSafeInteger(quantity)) return null;
    quantities.set(barcode, quantity);
  }
  if (!quantities.size) return null;
  const url = new URL('/he/basket', RAMI_LEVY);
  url.searchParams.set('items', [...quantities].map(([barcode, quantity]) => `${barcode},${quantity}`).join(';'));
  return url.href;
}

/** The Shufersal online code of a barcode, or null when Shufersal does not sell it online. */
export async function resolveShufersalCode(productCode: string, fetchImpl: FetchLike = fetch): Promise<string | null> {
  const cached = shufersalCodes.get(productCode);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.code;
  let found: string | null = null;
  let lookupError: unknown;
  for (const code of shufersalCodeCandidates(productCode)) {
    const response = await fetchImpl(shufersalProductUrl(code), {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    }).catch(error => { lookupError = error; return null; });
    if (!response) continue;
    // Only the status matters. Never await this: inside Next.js route handlers the response body
    // can be a tee'd copy whose cancel() waits forever for the other branch.
    void response.body?.cancel().catch(() => {});
    if (response.headers.get('cf-mitigated') === 'challenge') throw new StoreError('Shufersal presented a web security challenge.', 'STORE_SECURITY_CHALLENGE');
    if (response.status === 403 || response.status === 451) throw new StoreError('Shufersal refused product verification.', 'STORE_ACCESS_DENIED');
    if (response.status === 429) throw new StoreError('Shufersal is limiting product verification requests.', 'STORE_RATE_LIMITED');
    if (response.status === 200 || response.status === 301 || response.status === 302) {
      found = code;
      break;
    }
    if (response.status !== 404) lookupError = new Error(`Shufersal answered HTTP ${response.status}.`);
  }
  if (!found && lookupError) throw lookupError;
  shufersalCodes.set(productCode, { code: found, at: Date.now() });
  return found;
}

/** Rami Levy item ids (by barcode without leading zeros) that the online store sells. */
export async function lookupRamiLevyItems(barcodes: string[], store: number, fetchImpl: FetchLike = fetch): Promise<Map<string, string>> {
  const wanted = [...new Set(barcodes.map(code => code.replace(/^0+/u, '')))];
  if (!wanted.length) return new Map();
  const response = await fetchImpl(`${RAMI_LEVY}/api/catalog`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Locale: 'he', 'User-Agent': USER_AGENT },
    body: JSON.stringify({ store, items: wanted.join(','), itemsBy: 'barcode', size: wanted.length + 20 }),
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`Rami Levy answered HTTP ${response.status}.`);
  const data = await response.json() as { data?: Array<{ id: number | string; barcode: number | string }> };
  const ids = new Map<string, string>();
  for (const item of data.data ?? []) {
    const barcode = String(item.barcode).replace(/^0+/u, '');
    if (wanted.includes(barcode) && !ids.has(barcode)) ids.set(barcode, String(item.id));
  }
  return ids;
}

/** A link for every basket line: the product page when the store sells it online, otherwise a search. */
export async function resolveProductLinks(
  retailer: StoreRetailer,
  lines: TransferLine[],
  options: { ramiLevyStore: number; fetch?: FetchLike; signal?: AbortSignal; stopOnRestriction?: boolean }
): Promise<ProductLink[]> {
  const underlyingFetch = options.fetch ?? fetch;
  const signal = options.signal;
  const fetchImpl: FetchLike = signal ? (input, init) => underlyingFetch(input, {
    ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
  }) : underlyingFetch;
  if (retailer === 'rami_levy') {
    const ids = await lookupRamiLevyItems(lines.map(line => line.productCode), options.ramiLevyStore, fetchImpl).catch(() => null);
    signal?.throwIfAborted();
    return lines.map(line => {
      const id = ids?.get(line.productCode.replace(/^0+/u, '')) ?? null;
      return { ...line, onlineCode: id, availableOnline: Boolean(id), lookupFailed: !ids, url: ramiLevySearchUrl(id ? line.productCode : line.name) };
    });
  }

  const links: ProductLink[] = new Array(lines.length);
  let next = 0;
  let restricted: StoreError | undefined;
  const worker = async () => {
    while (next < lines.length && !restricted) {
      signal?.throwIfAborted();
      const index = next++;
      const line = lines[index]!;
      const code = await resolveShufersalCode(line.productCode, fetchImpl).catch(error => {
        if (error instanceof StoreError) restricted = error;
        return undefined;
      });
      signal?.throwIfAborted();
      links[index] = { ...line, onlineCode: code ?? null, availableOnline: Boolean(code), lookupFailed: code === undefined,
        url: code ? shufersalProductUrl(code) : shufersalSearchUrl(line.name) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(SHUFERSAL_CONCURRENCY, lines.length) }, worker));
  if (restricted && options.stopOnRestriction) throw restricted;
  return lines.map((line, index) => links[index] ?? { ...line, onlineCode: null, availableOnline: false,
    lookupFailed: true, url: shufersalSearchUrl(line.name) });
}
