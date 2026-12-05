import { z } from 'zod';
import { after } from 'next/server';
import { disconnectStore, loginToStore, requireCheckout } from '@/lib/checkout/service';
import { STORE_RETAILERS } from '@/lib/checkout/types';
import { getDb } from '@/lib/db/mongodb';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Both stores log in with the account's email (Rami Levy then texts the code to the account's phone).
const account = z.string().trim().email('Enter the email address of your store account.').max(200);

// The password is used once to log in on the server and is never stored or logged.
const LoginSchema = z.union([
  z.object({ retailer: z.literal('shufersal'), username: account, password: z.string().min(1, 'Enter your password.').max(200) }),
  z.object({ retailer: z.literal('rami_levy'), code: z.string().trim().regex(/^\d{4,8}$/u, 'The code must be 4 to 8 digits.') }),
  z.object({ retailer: z.literal('rami_levy'), username: account })
]);

/** Link the customer's own Shufersal or Rami Levy account (Rami Levy: send, then verify, an SMS code). */
export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const db = await getDb();
    const session = await requireSession(db, request);
    requireCheckout();
    const input = LoginSchema.parse(await readJson(request));
    return json(await loginToStore(db, session.checkoutOwnerId ?? session._id, input, { defer: work => after(() => work), signal: request.signal }));
  } catch (error) {
    return errorResponse(error);
  }
}

/** Unlink a store account: its saved session is deleted. */
export async function DELETE(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const db = await getDb();
    const session = await requireSession(db, request);
    const retailer = z.enum(STORE_RETAILERS).parse(new URL(request.url).searchParams.get('retailer'));
    await disconnectStore(db, session.checkoutOwnerId ?? session._id, retailer);
    return json({ retailer, connected: false });
  } catch (error) {
    return errorResponse(error);
  }
}
