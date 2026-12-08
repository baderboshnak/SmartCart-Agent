import { MongoServerError, type Db } from 'mongodb';
import { AppError } from '@/lib/shared/errors';
import { StoreError } from '@/lib/checkout/types';

export interface WorkerReply {
  status: number;
  body: { result: unknown } | { error: { code: string; message: string } };
}

interface RequestRecord {
  _id: string;
  fingerprint: string;
  expiresAt: Date;
  reply?: WorkerReply;
}

const requests = (db: Db) => db.collection<RequestRecord>('checkout_worker_requests');
const owners = (db: Db) => db.collection<{ _id: string; requestId: string; expiresAt: Date }>('checkout_worker_owners');
const duplicate = (error: unknown) => error instanceof MongoServerError && error.code === 11000;

export async function prepareWorkerJournal(db: Db): Promise<void> {
  await Promise.all([requests(db), owners(db)].map(collection =>
    collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'checkout_worker_expiry' })));
}

/** Record request IDs before execution so a retry cannot repeat a mutation, even after a restart. */
export async function oncePerCheckoutRequest(
  db: Db, id: string, fingerprint: string, run: () => Promise<WorkerReply>
): Promise<WorkerReply> {
  const collection = requests(db);
  try {
    await collection.insertOne({ _id: id, fingerprint, expiresAt: new Date(Date.now() + 15 * 60_000) });
  } catch (error) {
    if (!duplicate(error)) throw error;
    const previous = await collection.findOne({ _id: id });
    if (previous?.fingerprint !== fingerprint) throw new AppError('The checkout request ID was already used.', { status: 409, code: 'CHECKOUT_REQUEST_CONFLICT' });
    if (previous.reply) return previous.reply;
    throw new AppError('The previous checkout request may still be running. Check the retailer cart or account status before trying again.',
      { status: 409, code: 'CHECKOUT_REQUEST_PENDING' });
  }
  const reply = await run();
  await collection.updateOne({ _id: id }, { $set: { reply } });
  return reply;
}

/** Disallow overlap between linked-account updates and transfers for the same owner. */
export async function withCheckoutOwner<T>(db: Db, owner: string, requestId: string, task: () => Promise<T>): Promise<T> {
  const collection = owners(db);
  const now = new Date();
  try {
    await collection.updateOne({ _id: owner, expiresAt: { $lte: now } },
      { $set: { requestId, expiresAt: new Date(now.getTime() + 10 * 60_000) } }, { upsert: true });
  } catch (error) {
    if (!duplicate(error)) throw error;
    throw new StoreError('Another checkout operation is in progress for this account.', 'STORE_BUSY');
  }
  try {
    return await task();
  } finally {
    await collection.deleteOne({ _id: owner, requestId });
  }
}
