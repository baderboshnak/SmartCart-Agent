import { z } from 'zod';
import { basketStockIssues, prepareWizStoreHandoff, shufersalReviewMatches, wizStoreCartLinkKey } from '@/lib/checkout/wizstore-handoff';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { basketTransferLines, checkConnectedStock } from '@/lib/checkout/service';
import { CHECKOUT_CONFIRMATION_MS } from '@/lib/checkout/stock';
import { StoreError } from '@/lib/checkout/types';
import { wizStoreRetailer } from '@/lib/checkout/wizstore-retailers';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError, ConflictError, ValidationError } from '@/lib/shared/errors';
import { shownBaskets } from '@/lib/shopping/optimizer';

const requestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  storeKey: z.string().min(1).max(120)
}).strict();

export async function basketLinkResponse(request: Request, keshetOnly = false): Promise<Response> {
  try {
    assertSameOrigin(request);
    const key = wizStoreCartLinkKey();
    if (!key) throw new AppError('Basket links are unavailable.', { status: 503, code: 'BASKET_LINK_UNAVAILABLE' });
    const { expectedRevision, storeKey } = requestSchema.parse(await readJson(request, 1024));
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
    if (basket.retailer === 'shufersal') {
      const { lines } = basketTransferLines(cart, storeKey);
      const stock = await checkConnectedStock(db, session.checkoutOwnerId ?? session._id, 'shufersal', lines).catch(error => {
        if (error instanceof StoreError && error.code === 'STORE_TRANSFER_FAILED') return null;
        throw error;
      });
      const checkedAt = Date.now();
      const latest = await getOrCreateCart(db, session._id);
      if (latest.revision !== expectedRevision) throw new ConflictError();
      const stockIssues = basketStockIssues(basket, cart.calculation?.itemIds ?? [], stock);
      if (!stock || stockIssues.length || !lines.length) return json({ url: null, addManually: [], replacesExistingCart: false, stockIssues });
      const link = await prepareWizStoreHandoff(latest, expectedRevision, storeKey, key);
      const current = await getOrCreateCart(db, session._id);
      if (current.revision !== expectedRevision) throw new ConflictError();
      if (!link.addManually.length && link.url && (link.replacesExistingCart || !shufersalReviewMatches(link.url, lines, stock))) {
        throw new AppError('The store did not return a review list with the checked products and quantities.', { status: 503, code: 'BASKET_LINK_UNAVAILABLE' });
      }
      return json({ ...link, url: link.addManually.length ? null : link.url, validUntil: checkedAt + CHECKOUT_CONFIRMATION_MS });
    }
    const ids = [...new Set(basket.items.flatMap(item => item.products.map(product => product.productId)))];
    const stock = await supplierProducts(db, ids, { fresh: true, signal: AbortSignal.timeout(5_000) });
    if (!ids.length || !ids.every(id => stock[id]?.offer?.stock === 'inStock')) {
      throw new AppError('The retailer did not confirm live stock. The basket was not sent.', { status: 409, code: 'CHECKOUT_STOCK_UNCONFIRMED' });
    }
    const latest = await getOrCreateCart(db, session._id);
    const link = await prepareWizStoreHandoff(latest, expectedRevision, storeKey, key);
    return json({ ...link, url: link.addManually.length ? null : link.url });
  } catch (error) {
    if (keshetOnly && error instanceof AppError && error.code === 'BASKET_LINK_UNAVAILABLE') {
      return errorResponse(new AppError(error.message, { status: 503, code: 'KESHET_HANDOFF_UNAVAILABLE' }));
    }
    return errorResponse(error);
  }
}
