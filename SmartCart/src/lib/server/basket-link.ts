import { z } from 'zod';
import { basketStockIssues, prepareWizStoreHandoff, wizStoreCartLinkKey, type KeptProduct, type WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { CHECKOUT_CONFIRMATION_MS } from '@/lib/checkout/stock';
import { wizStoreRetailer } from '@/lib/checkout/wizstore-retailers';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { findProductsByIds } from '@/lib/db/products.repository';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError, ConflictError, ValidationError } from '@/lib/shared/errors';
import { shownBaskets } from '@/lib/shopping/optimizer';

const requestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  storeKey: z.string().min(1).max(120),
  reviewStockAtRetailer: z.literal(true).optional(),
  /** Products moved earlier that the customer wants to keep in a cart the link would replace. */
  keep: z.array(z.object({
    productId: z.string().min(1).max(200),
    packageCount: z.number().int().min(1).max(999)
  }).strict()).max(120).optional()
}).strict();

export async function basketLinkResponse(request: Request, keshetOnly = false): Promise<Response> {
  try {
    assertSameOrigin(request);
    const key = wizStoreCartLinkKey();
    if (!key) throw new AppError('Basket links are unavailable.', { status: 503, code: 'BASKET_LINK_UNAVAILABLE' });
    const { expectedRevision, storeKey, reviewStockAtRetailer, keep = [] } = requestSchema.parse(await readJson(request, 32 * 1024));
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
    if (keep.length && !retailer.replacesCart) throw new ValidationError('This store keeps its cart when a basket is added.');
    const allowsUnconfirmed = retailer.reviewList || retailer.replacesCart ||
      (!keshetOnly && retailer.reviewUnconfirmed && reviewStockAtRetailer);
    const ids = [...new Set(basket.items.flatMap(item => item.products.map(product => product.productId)))];
    const keepIds = keep.map(entry => entry.productId);
    const [stock, keptRecords] = await Promise.all([
      supplierProducts(db, [...new Set([...ids, ...keepIds])], { fresh: true, signal: AbortSignal.timeout(5_000) }),
      findProductsByIds(db, keepIds)
    ]);
    if (!ids.length || (!allowsUnconfirmed && !ids.every(id => stock[id]?.offer?.stock === 'inStock'))) {
      throw new AppError('The retailer did not confirm live stock. The basket was not sent.', { status: 409, code: 'CHECKOUT_STOCK_UNCONFIRMED' });
    }
    const checkedAt = Date.now();
    const stockIssues = basketStockIssues(basket, cart.calculation?.itemIds ?? [], stock);
    if (stockIssues.length) {
      // Nothing is sent until the customer replaces or removes what the store cannot supply.
      const blocked: WizStoreHandoff = { url: null, addManually: [], replacesExistingCart: false, stockIssues };
      return json(blocked);
    }
    const kept: KeptProduct[] = [];
    const notKept: string[] = [];
    for (const { productId, packageCount } of keep) {
      const record = keptRecords.get(productId);
      const offer = stock[productId]?.offer;
      // These are not in the SmartCart basket, so there is no line to pick a substitute for: name them instead.
      const unavailable = offer?.stock === 'outOfStock' || (offer?.purchaseLimit !== undefined && packageCount > offer.purchaseLimit);
      if (!record || record.retailer !== basket.retailer || unavailable) notKept.push(productId);
      else kept.push({ productCode: record.productCode, productName: record.name, packageCount, package: record.package });
    }
    const latest = await getOrCreateCart(db, session._id);
    const link = await prepareWizStoreHandoff(latest, expectedRevision, storeKey, key, fetch, kept);
    const current = await getOrCreateCart(db, session._id);
    if (current.revision !== expectedRevision) throw new ConflictError();
    return json({
      ...link,
      ...(notKept.length && { notKept }),
      url: !allowsUnconfirmed && link.addManually.length ? null : link.url,
      validUntil: checkedAt + CHECKOUT_CONFIRMATION_MS
    });
  } catch (error) {
    if (keshetOnly && error instanceof AppError && error.code === 'BASKET_LINK_UNAVAILABLE') {
      return errorResponse(new AppError(error.message, { status: 503, code: 'KESHET_HANDOFF_UNAVAILABLE' }));
    }
    return errorResponse(error);
  }
}
