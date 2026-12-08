import { transferBasket } from '@/lib/checkout/service';
import type { TransferResult } from '@/lib/checkout/types';
import { runCheckoutOperation, usesCheckoutWorker } from '@/lib/checkout/worker-client';
import { StoreTransferSchema } from '@/lib/checkout/worker-protocol';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { getCheckoutConfig } from '@/lib/env';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError, ConflictError } from '@/lib/shared/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** Fill the customer's own store cart with the basket SmartCart shows. */
export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const db = await getDb();
    const session = await requireSession(db, request);
    const { expectedRevision, storeKey, existing } = StoreTransferSchema.parse(await readJson(request, 8192));
    if (!getCheckoutConfig().enabled) throw new AppError('Store checkout is disabled.', { status: 503, code: 'CHECKOUT_DISABLED' });
    const owner = session.checkoutOwnerId ?? session._id;
    if (usesCheckoutWorker()) {
      const transfer = await runCheckoutOperation<TransferResult>({
        action: 'transfer', owner, sessionId: session._id, expectedRevision, storeKey, existing
      }, request.signal);
      return json({ transfer });
    }
    const cart = await getOrCreateCart(db, session._id);
    if (cart.revision !== expectedRevision) throw new ConflictError();
    return json({ transfer: await transferBasket(db, session._id, cart, storeKey, owner, existing) });
  } catch (error) {
    return errorResponse(error);
  }
}
