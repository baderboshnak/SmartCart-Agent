import type { Basket } from '@engine/smartcart-basket-optimizer.mjs';
import { z } from 'zod';
import { AppError, ConflictError, ValidationError } from '@/lib/shared/errors';
import type { Cart } from '@/lib/shared/types';
import { shownBaskets } from '@/lib/shopping/optimizer';
import { wizStoreRetailer } from '@/lib/checkout/wizstore-retailers';
import { shufersalCodeCandidates } from '@/lib/checkout/links';
import type { SupplierProduct } from '@/lib/catalog/supplier-products';

export interface BasketStockIssue {
  itemId: string;
  productId: string;
  product: string;
  status: 'outOfStock' | 'quantityUnavailable';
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
  /** Products (ids) the customer asked to keep that the store no longer supplies. */
  notKept?: string[];
  validUntil?: number;
}

/** A product moved to this retailer earlier that the customer keeps, although the basket no longer has it. */
export interface KeptProduct {
  productCode: string | null;
  productName: string;
  packageCount: number;
  package: { isWeighted: boolean };
}

/** Record every issue against the SmartCart item that needs a replacement. */
export function basketStockIssues(basket: Basket, itemIds: string[], stock: Record<string, SupplierProduct>): BasketStockIssue[] {
  const quantities = new Map<string, number>();
  for (const product of basket.items.flatMap(line => line.products)) {
    const code = product.productCode;
    if (code && !product.package.isWeighted) quantities.set(code, (quantities.get(code) ?? 0) + product.packageCount);
  }
  return basket.items.flatMap(line => line.products.flatMap((product): BasketStockIssue[] => {
    const offer = stock[product.productId]?.offer;
    const issue = { itemId: itemIds[line.itemIndex] ?? '', productId: product.productId, product: product.productName };
    if (offer?.stock === 'outOfStock') return [{ ...issue, status: 'outOfStock' }];
    if (offer?.purchaseLimit !== undefined && product.productCode &&
        (quantities.get(product.productCode) ?? 0) > offer.purchaseLimit) return [{ ...issue, status: 'quantityUnavailable' }];
    return [];
  }));
}

/** Check the review URL against the actual request, including Shufersal's short SKU aliases. */
function shufersalReviewMatches(target: URL, quantities: Map<string, number>, providerOmittedItems: boolean): boolean {
  const items = target.searchParams.get('items')?.split(',') ?? [];
  if (target.pathname !== '/online/he/affiliate' || !items.length || (!providerOmittedItems && items.length !== quantities.size)) return false;
  const remaining = new Map(quantities);
  for (const item of items) {
    const match = item.match(/^(P_\d+):(\d+):(?:true|false)$/u);
    if (!match) return false;
    const candidates = [...remaining].filter(([barcode]) => shufersalCodeCandidates(barcode).includes(match[1]!));
    if (candidates.length !== 1 || candidates[0]![1] !== Number(match[2])) return false;
    remaining.delete(candidates[0]![0]);
  }
  return providerOmittedItems || remaining.size === 0;
}

export function wizStoreCartLinkKey(): string | undefined {
  return process.env.SMARTCART_WIZSTORE_CART_LINK_KEY?.trim() || process.env.SMARTCART_KESHET_CART_LINK_KEY?.trim();
}

/**
 * Build a link only for the verified basket shown to this customer. `kept` adds products from an earlier
 * move, for a retailer whose link replaces the whole cart; the basket's own quantities win.
 */
export async function prepareWizStoreHandoff(cart: Cart, expectedRevision: number, storeKey: string,
  key: string, fetchImpl = fetch, kept: KeptProduct[] = []): Promise<WizStoreHandoff> {
  if (cart.revision !== expectedRevision) throw new ConflictError();
  const basket = shownBaskets(cart).parts.find(part => part.storeKey === storeKey);
  const retailer = basket && wizStoreRetailer(basket.retailer);
  if (!basket || !retailer) throw new ValidationError('Choose a complete basket from a supported store first.');

  const addManually = new Set<string>();
  const quantities = new Map<string, number>();
  const basketProducts = basket.items.flatMap(item => item.products);
  const basketCodes = new Set(basketProducts.map(product => product.productCode));
  for (const product of [...basketProducts, ...kept.filter(entry => !basketCodes.has(entry.productCode))]) {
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
    if (retailer.reviewList && (replaces_existing_cart || !shufersalReviewMatches(target, quantities, Boolean(add_manually?.length)))) {
      throw unavailable();
    }
  }
  for (const item of add_manually ?? []) addManually.add(item);
  return { url, addManually: [...addManually], replacesExistingCart: Boolean(url && (retailer.replacesCart || replaces_existing_cart)) };
}
