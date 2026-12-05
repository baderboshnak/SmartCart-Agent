import { z } from 'zod';
import { transferBasket } from '@/lib/checkout/service';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { ConflictError } from '@/lib/shared/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const TransferSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  /** Which store order of a split basket to send. */
  storeKey: z.string().trim().min(1).max(120).optional(),
  /** Products already in the store cart that the basket does not have: keep them, or replace them. */
  existing: z.enum(['keep', 'replace']).optional()
});

/** Fill the customer's own store cart with the basket SmartCart shows. They open it on any device. */
export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const db = await getDb();
    const session = await requireSession(db, request);
    const { expectedRevision, storeKey, existing } = TransferSchema.parse(await readJson(request));
    const cart = await getOrCreateCart(db, session._id);
    if (cart.revision !== expectedRevision) throw new ConflictError();
    return json({ transfer: await transferBasket(db, session._id, cart, storeKey, session.checkoutOwnerId ?? session._id, existing) });
  } catch (error) {
    return errorResponse(error);
  }
}
