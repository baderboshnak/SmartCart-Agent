import type { Basket } from '@engine/smartcart-basket-optimizer.mjs';
import { z } from 'zod';
import { AppError, ConflictError, ValidationError } from '@/lib/shared/errors';
import type { Cart } from '@/lib/shared/types';
import { shownBaskets } from '@/lib/shopping/optimizer';
import { wizStoreRetailer } from '@/lib/checkout/wizstore-retailers';
import type { CheckoutStock, CheckoutStockOffer } from '@/lib/checkout/stock';
import type { TransferLine } from '@/lib/checkout/types';

export interface BasketStockIssue {
  itemId: string;
  product: string;
  status: Exclude<CheckoutStock, 'inStock'>;
}

const providerResponse = z.object({
  data: z.object({
    url: z.string().nullable(),
    replaces_existing_cart: z.boolean().optional(),
    add_manually: z.array(z.string()).optional()
  })
});

export interface WizStoreHandoff {
  url: string | null;
  addManually: string[];
  replacesExistingCart: boolean;
  stockIssues?: BasketStockIssue[];
  validUntil?: number;
}

/** Record every issue against the SmartCart item that needs a replacement. */
export function basketStockIssues(basket: Basket, itemIds: string[], stock: ReadonlyMap<string, CheckoutStockOffer> | null): BasketStockIssue[] {
  return basket.items.flatMap(line => line.products.flatMap((product): BasketStockIssue[] => {
    const status = !product.package.isWeighted && product.productCode ? stock?.get(product.productCode)?.status ?? 'unknown' : 'unknown';
    return status === 'inStock' ? [] : [{ itemId: itemIds[line.itemIndex] ?? '', product: product.productName, status }];
  }));
}

/** The retailer's review link must carry exactly the codes and quantities we checked. */
export function shufersalReviewMatches(link: string, lines: TransferLine[], stock: ReadonlyMap<string, CheckoutStockOffer>): boolean {
  const target = URL.parse(link);
  const items = target?.searchParams.get('items')?.split(',') ?? [];
  if (target?.pathname !== '/online/he/affiliate' || items.length !== lines.length) return false;
  const expected = new Map(lines.map(line => [stock.get(line.productCode)?.onlineCode, line.packageCount]));
  if (expected.size !== lines.length || expected.has(undefined)) return false;
  for (const item of items) {
    const match = item.match(/^(P_\d+):(\d+):(?:true|false)$/u);
    if (!match || expected.get(match[1]) !== Number(match[2])) return false;
    expected.delete(match[1]);
  }
  return expected.size === 0;
}

export function wizStoreCartLinkKey(): string | undefined {
  return process.env.SMARTCART_WIZSTORE_CART_LINK_KEY?.trim() || process.env.SMARTCART_KESHET_CART_LINK_KEY?.trim();
}

/** Build a link only for the verified basket shown to this customer. */
export async function prepareWizStoreHandoff(cart: Cart, expectedRevision: number, storeKey: string,
  key: string, fetchImpl = fetch): Promise<WizStoreHandoff> {
  if (cart.revision !== expectedRevision) throw new ConflictError();
  const basket = shownBaskets(cart).parts.find(part => part.storeKey === storeKey);
  const retailer = basket && wizStoreRetailer(basket.retailer);
  if (!basket || !retailer) throw new ValidationError('Choose a complete basket from a supported store first.');

  const addManually = new Set<string>();
  const quantities = new Map<string, number>();
  for (const product of basket.items.flatMap(item => item.products)) {
    const code = product.productCode;
    if (product.package.isWeighted || !code || !/^\d{1,18}$/u.test(code) ||
        !Number.isSafeInteger(product.packageCount) || product.packageCount < 1) {
      addManually.add(product.productName);
      continue;
    }
    const count = (quantities.get(code) ?? 0) + product.packageCount;
    if (!Number.isSafeInteger(count)) throw new ValidationError('The basket has an invalid quantity.');
    quantities.set(code, count);
  }
  if (!quantities.size) return { url: null, addManually: [...addManually], replacesExistingCart: false };
  if (quantities.size > 120) throw new ValidationError('Basket links support up to 120 different products.');

  const endpoint = new URL('https://wizstore.co.il/api/v1/cart-link');
  endpoint.searchParams.set('chain', retailer.chain);
  endpoint.searchParams.set('items', [...quantities].map(([code, count]) => `${count} ${code}`).join('|'));
  const unavailable = () => new AppError('Could not prepare the basket link.', {
    status: 503, code: 'BASKET_LINK_UNAVAILABLE'
  });
  const response = await fetchImpl(endpoint, {
    headers: { 'x-api-key': key, Accept: 'application/json' },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000)
  }).catch(() => { throw unavailable(); });
  if (!response.ok) throw unavailable();
  const result = providerResponse.safeParse(await response.json().catch(() => null));
  if (!result.success) throw unavailable();
  const { url, add_manually, replaces_existing_cart } = result.data.data;
  if (url) {
    const target = URL.parse(url);
    if (!target || target.protocol !== 'https:' || target.port || target.username || target.password ||
        target.hostname.replace(/^www\./u, '') !== retailer.storefront.replace(/^www\./u, '')) {
      console.warn('[smartcart] WizStore returned an unrecognized storefront', basket.retailer, target?.hostname);
      throw unavailable();
    }
  }
  for (const item of add_manually ?? []) addManually.add(item);
  return { url, addManually: [...addManually], replacesExistingCart: replaces_existing_cart ?? false };
}
