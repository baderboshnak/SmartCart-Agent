import { getCart, getOrCreateCart } from '@/lib/db/carts.repository';
import { archiveCart } from '@/lib/db/shopping-memory.repository';
import { getDb } from '@/lib/db/mongodb';
import { authenticateSession, createSession, updateSessionState } from '@/lib/db/sessions.repository';
import { assertSameOrigin, errorResponse, json } from '@/lib/server/http';
import { readSessionCookie, requireSession, sessionCookieHeader } from '@/lib/server/session-cookie';
import { UnauthorizedError } from '@/lib/shared/errors';
import { createTerminalTrace } from '@/lib/server/terminal-trace';
import type { ShoppingSession } from '@/lib/shared/types';
import { toCartView } from '@/lib/shopping/cart-view';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function publicSession(session: ShoppingSession) {
  return {
    messages: session.messages.map(({ id, role, content, kind, options, form, via, hasPhoto, attachment, createdAt }) => ({
      id, role, content, kind, ...(options?.length ? { options } : {}), ...(form ? { form } : {}), ...(via ? { via } : {}), ...(hasPhoto ? { hasPhoto } : {}),
      ...(attachment ? { attachment } : {}), createdAt
    })),
    pendingClarification: session.pendingClarification ? {
      question: session.pendingClarification.question, options: session.pendingClarification.options
    } : null
  };
}

/** The current session (from the secret cookie) with its conversation and cart. */
export async function GET(request: Request): Promise<Response> {
  const trace = createTerminalTrace('session');
  trace('restore.started');
  try {
    const db = await getDb();
    trace('database.ready');
    const session = await requireSession(db, request);
    const cookie = readSessionCookie(request)!;
    trace('session.validated');
    const cart = await getOrCreateCart(db, session._id);
    await updateSessionState(db, session._id, {});
    trace('restore.completed', { messageCount: session.messages.length, cartRevision: cart.revision, itemCount: cart.items.length });
    return json({ session: publicSession(session), cart: toCartView(cart) }, {
      headers: { 'Set-Cookie': sessionCookieHeader(session._id, cookie.token, request) }
    });
  } catch (error) {
    return errorResponse(error, trace);
  }
}

/** Start a new anonymous session. The cookie carries the only copy of its secret token. */
export async function POST(request: Request): Promise<Response> {
  const trace = createTerminalTrace('session');
  trace('create.started');
  try {
    assertSameOrigin(request);
    const db = await getDb();
    trace('database.ready');
    const cookie = readSessionCookie(request);
    const previous = cookie ? await authenticateSession(db, cookie.sessionId, cookie.token).catch(error => {
      if (error instanceof UnauthorizedError) return null;
      throw error;
    }) : null;
    const previousOwner = previous?.checkoutOwnerId ?? previous?._id;
    const previousCart = previous && await getCart(db, previous._id);
    if (previousCart && previousOwner) await archiveCart(db, previousOwner, previousCart);
    const { session, token } = await createSession(db, previousOwner);
    trace('session.saved');
    // Starting over empties the cart. The customer still shops in the same stores.
    const cart = await getOrCreateCart(db, session._id, previousCart?.storeKeys);
    trace('create.completed', { cartRevision: cart.revision, itemCount: cart.items.length });
    return json(
      { session: publicSession(session), cart: toCartView(cart) },
      { status: 201, headers: { 'Set-Cookie': sessionCookieHeader(session._id, token, request) } }
    );
  } catch (error) {
    return errorResponse(error, trace);
  }
}
