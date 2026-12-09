import { z } from 'zod';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { errorResponse, json } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { ConflictError } from '@/lib/shared/errors';
import { itemSubstitutes } from '@/lib/shopping/substitutions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Query = z.object({
  itemId: z.string().min(1).max(64),
  revision: z.coerce.number().int().nonnegative(),
  storeKey: z.string().trim().max(120).optional(),
  /** The customer's own words, typed or spoken, e.g. "חלב תנובה 1%". */
  q: z.string().trim().max(120).optional(),
  /** "1": only products the retailer's online store sells. */
  online: z.enum(['1']).optional()
});

/** Products the customer can pick instead of what the basket buys for one cart line. */
export async function GET(request: Request): Promise<Response> {
  try {
    const query = Query.parse(Object.fromEntries(new URL(request.url).searchParams));
    const db = await getDb();
    const session = await requireSession(db, request);
    const cart = await getOrCreateCart(db, session._id);
    if (cart.revision !== query.revision) throw new ConflictError();
    return json(await itemSubstitutes(db, cart, {
      itemId: query.itemId, storeKey: query.storeKey, query: query.q, onlineOnly: query.online === '1',
      checkoutOwnerId: session.checkoutOwnerId ?? session._id
    }));
  } catch (error) {
    return errorResponse(error);
  }
}
