import { basketLinks } from '@/lib/checkout/service';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { errorResponse, json } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Links to every basket product on the store's website: works without a store login, on any host. */
export async function GET(request: Request): Promise<Response> {
  try {
    const db = await getDb();
    const session = await requireSession(db, request);
    const storeKey = new URL(request.url).searchParams.get('storeKey')?.slice(0, 120) || null;
    return json(await basketLinks(await getOrCreateCart(db, session._id), storeKey));
  } catch (error) {
    return errorResponse(error);
  }
}
