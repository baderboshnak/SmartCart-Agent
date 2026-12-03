import { z } from 'zod';
import { getDb } from '@/lib/db/mongodb';
import { getToppingPoll, toppingPollView, voteForTopping } from '@/lib/db/topping-polls.repository';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { getMatcher } from '@/lib/server/services';
import { UnauthorizedError } from '@/lib/shared/errors';
import { importToppingPoll } from '@/lib/shopping/topping-poll';
import { CartPipeline } from '@/lib/shopping/pipeline';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ token: string }> };
const guestKey = z.uuid({ version: 'v4' });
const change = z.discriminatedUnion('action', [
  z.object({ action: z.literal('vote'), guestId: guestKey, choice: z.string().regex(/^[1-8]$/u) }),
  z.object({ action: z.literal('import') })
]);

async function currentOwner(db: Awaited<ReturnType<typeof getDb>>, request: Request) {
  try {
    const session = await requireSession(db, request);
    return session.checkoutOwnerId ?? session._id;
  } catch (error) {
    if (error instanceof UnauthorizedError) return undefined;
    throw error;
  }
}

export async function GET(request: Request, context: Context) {
  try {
    const { token } = await context.params;
    const db = await getDb();
    const guestId = guestKey.safeParse(request.headers.get('x-smartcart-guest'));
    const [poll, owner] = await Promise.all([getToppingPoll(db, token), currentOwner(db, request)]);
    return json(toppingPollView(poll, owner, guestId.data));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    assertSameOrigin(request);
    const { token } = await context.params;
    const input = change.parse(await readJson(request, 1_000));
    const db = await getDb();
    if (input.action === 'vote') {
      const poll = await voteForTopping(db, token, input.guestId, input.choice);
      return json(toppingPollView(poll, await currentOwner(db, request), input.guestId));
    }
    const session = await requireSession(db, request);
    const pipeline = new CartPipeline({ db, matcher: getMatcher(request.signal), signal: request.signal });
    await importToppingPoll(db, token, session._id, session.checkoutOwnerId ?? session._id, pipeline);
    return json({ imported: true });
  } catch (error) {
    return errorResponse(error);
  }
}
