import { z } from 'zod';
import { prepareKeshetHandoff } from '@/lib/checkout/keshet-handoff';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError } from '@/lib/shared/errors';

export const runtime = 'nodejs';

const requestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  storeKey: z.string().min(1).max(120)
}).strict();

export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const key = process.env.SMARTCART_KESHET_CART_LINK_KEY?.trim();
    if (!key) throw new AppError('Keshet Teamim basket links are unavailable.', { status: 503, code: 'KESHET_HANDOFF_UNAVAILABLE' });
    const { expectedRevision, storeKey } = requestSchema.parse(await readJson(request, 1024));
    const db = await getDb();
    const session = await requireSession(db, request);
    const cart = await getOrCreateCart(db, session._id);
    const link = await prepareKeshetHandoff(cart, expectedRevision, storeKey, key);
    return json(link);
  } catch (error) {
    return errorResponse(error);
  }
}
