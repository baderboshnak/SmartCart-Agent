import { z } from 'zod';
import { disconnectStore, loginToStore } from '@/lib/checkout/service';
import { STORE_RETAILERS, type LoginResult } from '@/lib/checkout/types';
import { checkoutWorkerConfigured, runCheckoutOperation, usesCheckoutWorker } from '@/lib/checkout/worker-client';
import { StoreLoginSchema } from '@/lib/checkout/worker-protocol';
import { getDb } from '@/lib/db/mongodb';
import { getCheckoutConfig } from '@/lib/env';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { AppError, ValidationError } from '@/lib/shared/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** Link the customer's own retailer account. */
export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const db = await getDb();
    const session = await requireSession(db, request);
    if (!getCheckoutConfig().enabled) throw new AppError('Store checkout is disabled.', { status: 503, code: 'CHECKOUT_DISABLED' });
    const parsed = StoreLoginSchema.safeParse(await readJson(request, 8192));
    if (!parsed.success) throw new ValidationError('Enter the required sign-in details or a valid verification code.');
    const input = parsed.data;
    const owner = session.checkoutOwnerId ?? session._id;
    if (usesCheckoutWorker()) return json(await runCheckoutOperation<LoginResult>({ action: 'login', owner, input }, request.signal));
    return json(await loginToStore(db, owner, input));
  } catch (error) {
    return errorResponse(error);
  }
}

/** Unlink a store account. */
export async function DELETE(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const db = await getDb();
    const session = await requireSession(db, request);
    const retailer = z.enum(STORE_RETAILERS).parse(new URL(request.url).searchParams.get('retailer'));
    const owner = session.checkoutOwnerId ?? session._id;
    if (checkoutWorkerConfigured()) return json(await runCheckoutOperation({ action: 'logout', owner, retailer }, request.signal));
    await disconnectStore(db, owner, retailer);
    return json({ retailer, connected: false });
  } catch (error) {
    return errorResponse(error);
  }
}
