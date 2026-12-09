import { z } from 'zod';
import { basketStockIssues, prepareWizStoreHandoff, wizStoreCartLinkKey } from '@/lib/checkout/wizstore-handoff';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { CHECKOUT_CONFIRMATION_MS } from '@/lib/checkout/stock';
import { wizStoreRetailer } from '@/lib/checkout/wizstore-retailers';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError, ConflictError, ValidationError } from '@/lib/shared/errors';
import { shownBaskets } from '@/lib/shopping/optimizer';

const requestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  storeKey: z.string().min(1).max(120),
  reviewStockAtRetailer: z.literal(true).optional()
}).strict();

export async function basketLinkResponse(request: Request, keshetOnly = false): Promise<Response> {
  try {
    assertSameOrigin(request);
    const key = wizStoreCartLinkKey();
    if (!key) throw new AppError('Basket links are unavailable.', { status: 503, code: 'BASKET_LINK_UNAVAILABLE' });
    const { expectedRevision, storeKey, reviewStockAtRetailer } = requestSchema.parse(await readJson(request, 1024));
    const db = await getDb();
    const session = await requireSession(db, request);
    if (keshetOnly && !storeKey.startsWith('keshet_teamim:')) {
      throw new ValidationError('Choose a complete basket from Keshet Teamim first.');
    }
    const cart = await getOrCreateCart(db, session._id);
    if (cart.revision !== expectedRevision) throw new ConflictError();
    const basket = shownBaskets(cart).parts.find(part => part.storeKey === storeKey);
    const retailer = basket && wizStoreRetailer(basket.retailer);
    if (!basket || !retailer) throw new ValidationError('Choose a complete basket from a supported store first.');
    const allowsUnconfirmed = retailer.reviewList || retailer.replacesCart ||
      (!keshetOnly && retailer.reviewUnconfirmed && reviewStockAtRetailer);
    const ids = [...new Set(basket.items.flatMap(item => item.products.map(product => product.productId)))];
    const stock = await supplierProducts(db, ids, { fresh: true, signal: AbortSignal.timeout(5_000) });
    if (!ids.length || (!allowsUnconfirmed && !ids.every(id => stock[id]?.offer?.stock === 'inStock'))) {
      throw new AppError('The retailer did not confirm live stock. The basket was not sent.', { status: 409, code: 'CHECKOUT_STOCK_UNCONFIRMED' });
    }
    const checkedAt = Date.now();
    const stockIssues = basketStockIssues(basket, cart.calculation?.itemIds ?? [], stock);
    const excluded = new Set(stockIssues.map(issue => issue.productId));
    const latest = await getOrCreateCart(db, session._id);
    const link = await prepareWizStoreHandoff(latest, expectedRevision, storeKey, key, fetch, excluded);
    const current = await getOrCreateCart(db, session._id);
    if (current.revision !== expectedRevision) throw new ConflictError();
    return json({
      ...link, stockIssues,
      url: !allowsUnconfirmed && (link.addManually.length || stockIssues.length) ? null : link.url,
      validUntil: checkedAt + CHECKOUT_CONFIRMATION_MS
    });
  } catch (error) {
    if (keshetOnly && error instanceof AppError && error.code === 'BASKET_LINK_UNAVAILABLE') {
      return errorResponse(new AppError(error.message, { status: 503, code: 'KESHET_HANDOFF_UNAVAILABLE' }));
    }
    return errorResponse(error);
  }
}
