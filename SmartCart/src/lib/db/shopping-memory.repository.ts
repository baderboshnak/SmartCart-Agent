import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import { collections } from '@/lib/db/mongodb';
import { supportedMode, type Cart, type ConstraintEvidence, type ShoppingChoice } from '@/lib/shared/types';

type CartSnapshot = Pick<Cart, 'items' | 'recipePlans' | 'mode' | 'budget' | 'selectedStoreKey'>;

export type ShoppingMemory =
  | { type: 'choice'; topic: string; kind: 'recipe' | 'product'; choice: ShoppingChoice }
  | { type: 'brand'; topic: string; terms: string[]; evidence: ConstraintEvidence[] }
  | { type: 'cart'; topic: 'previous'; snapshot: CartSnapshot }
  | PantryMemory;

export interface PantryMemory {
  type: 'pantry';
  topic: string;
  product: string;
  terms: string[];
  source: 'home' | 'purchase';
  confirmedFor: string | null;
  recordedAt: string;
  inStock: boolean;
}

export type ShoppingMemoryDocument = ShoppingMemory & { _id: string; ownerId: string; updatedAt: Date };

export const memoryKey = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');

export async function listShoppingMemory(db: Db, ownerId: string): Promise<ShoppingMemory[]> {
  const collection = collections.shoppingMemory(db);
  const [choices, pantry] = await Promise.all([
    collection.find({ ownerId, type: { $in: ['brand', 'choice'] } }).sort({ updatedAt: -1 }).limit(40).toArray(),
    collection.find({ ownerId, type: 'pantry' }).sort({ updatedAt: -1 }).limit(50).toArray()
  ]);
  return [...choices, ...pantry].map(({ _id, ownerId: _owner, updatedAt, ...memory }) => memory);
}

export async function saveShoppingMemory(db: Db, ownerId: string, entry: ShoppingMemory): Promise<void> {
  const scope = entry.type === 'choice' ? ['choice', entry.kind] : [entry.type];
  const key = createHash('sha256').update(JSON.stringify([ownerId, ...scope, memoryKey(entry.topic)])).digest('hex');
  await collections.shoppingMemory(db).findOneAndUpdate({ _id: key }, {
    $set: { ...entry, ownerId, updatedAt: new Date() }, $setOnInsert: { _id: key }
  }, { upsert: true });
}

/** Products the customer now has to buy are no longer assumed to be at home in later requests. */
export async function savePantryAnswers(db: Db, ownerId: string, memory: ShoppingMemory[], answers: Record<string, boolean> = {}): Promise<void> {
  const missing = memory.filter((entry): entry is PantryMemory => entry.type === 'pantry' && entry.inStock && answers[entry.topic] === false);
  for (const entry of missing) entry.inStock = false;
  await Promise.all(missing.map(entry => saveShoppingMemory(db, ownerId, { ...entry, recordedAt: new Date().toISOString() })));
}

function snapshotOf(cart: CartSnapshot): CartSnapshot {
  const { items, recipePlans, mode, budget, selectedStoreKey } = cart;
  return { items, recipePlans, mode: supportedMode(mode), budget, selectedStoreKey };
}

export async function archiveCart(db: Db, ownerId: string, cart: Cart): Promise<void> {
  if (cart.items.length) await saveShoppingMemory(db, ownerId, { type: 'cart', topic: 'previous', snapshot: snapshotOf(cart) });
}

export async function previousCart(db: Db, ownerId: string, currentSessionId: string): Promise<CartSnapshot | null> {
  const saved = await collections.shoppingMemory(db).findOne({ ownerId, type: 'cart', topic: 'previous' });
  if (saved?.type === 'cart') return snapshotOf(saved.snapshot);
  // Older sessions did not archive the cart, but an unexpired cart can still belong to this shopper.
  const sessions = await collections.sessions(db).find({
    _id: { $ne: currentSessionId }, $or: [{ _id: ownerId }, { checkoutOwnerId: ownerId }], expiresAt: { $gt: new Date() }
  }).project<{ _id: string }>({ _id: 1 }).sort({ createdAt: -1 }).limit(25).toArray();
  if (!sessions.length) return null;
  const prior = await collections.carts(db).findOne({
    sessionId: { $in: sessions.map(session => session._id) }, 'items.0': { $exists: true }, expiresAt: { $gt: new Date() }
  }, { sort: { updatedAt: -1 } });
  return prior ? snapshotOf(prior) : null;
}
