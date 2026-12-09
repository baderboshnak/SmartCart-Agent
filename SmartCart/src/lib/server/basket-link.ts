import { z } from 'zod';
import { prepareWizStoreHandoff, wizStoreCartLinkKey } from '@/lib/checkout/wizstore-handoff';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError, ValidationError } from '@/lib/shared/errors';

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
    const link = await prepareWizStoreHandoff(cart, expectedRevision, storeKey, key);
    return json(link);
  } catch (error) {
    if (keshetOnly && error instanceof AppError && error.code === 'BASKET_LINK_UNAVAILABLE') {
      return errorResponse(new AppError(error.message, { status: 503, code: 'KESHET_HANDOFF_UNAVAILABLE' }));
    }
    return errorResponse(error);
  }
}
