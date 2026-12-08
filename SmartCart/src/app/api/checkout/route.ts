import { getCheckoutStatus } from '@/lib/checkout/service';
import { getDb } from '@/lib/db/mongodb';
import { errorResponse, json } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 100;

/** Whether this server can fill store carts, and which store accounts this session has linked. */
export async function GET(request: Request): Promise<Response> {
  try {
    const db = await getDb();
    const session = await requireSession(db, request);
    return json(await getCheckoutStatus(db, session.checkoutOwnerId ?? session._id));
  } catch (error) {
    return errorResponse(error);
  }
}
