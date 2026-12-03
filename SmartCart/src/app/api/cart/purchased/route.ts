import { z } from 'zod';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getDb } from '@/lib/db/mongodb';
import { archiveCart, memoryKey, saveShoppingMemory } from '@/lib/db/shopping-memory.repository';
import { assertSameOrigin, errorResponse, json, readJson } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { ConflictError, ValidationError } from '@/lib/shared/errors';
import { isCalculationFresh, shownBaskets } from '@/lib/shopping/optimizer';

export const runtime = 'nodejs';

const purchase = z.object({ storeKey: z.string().min(1).max(120), revision: z.number().int().nonnegative() });

/** Confirm a completed purchase for the one store order visible at this revision. */
export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const { storeKey, revision } = purchase.parse(await readJson(request));
    const db = await getDb();
    const session = await requireSession(db, request);
    const cart = await getOrCreateCart(db, session._id);
    if (cart.revision !== revision) throw new ConflictError();
    const part = isCalculationFresh(cart) && shownBaskets(cart).parts.find(candidate => candidate.storeKey === storeKey);
    if (!part || !cart.calculation?.verification.passed) throw new ValidationError('Choose a priced store order before confirming a purchase.');
    const recordedAt = new Date().toISOString();
    const entries = part.items.flatMap(line => {
      const item = cart.items.find(candidate => candidate.id === cart.calculation?.itemIds[line.itemIndex]);
      if (!item || !line.products.length) return [];
      const terms = item.searchTerms;
      const topic = memoryKey(terms[0] ?? item.product);
      const product = line.products.map(product => product.productName).join(', ');
      return [{ type: 'pantry' as const, topic, product, terms, source: 'purchase' as const, confirmedFor: null, recordedAt, inStock: true }];
    });
    const owner = session.checkoutOwnerId ?? session._id;
    const unique = [...new Map(entries.map(entry => [entry.topic, entry])).values()];
    await Promise.all(unique.map(entry => saveShoppingMemory(db, owner, entry)));
    await archiveCart(db, owner, cart);
    return json({ saved: unique.length });
  } catch (error) {
    return errorResponse(error);
  }
}
