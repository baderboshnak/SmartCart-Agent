import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoServerError, type Db } from 'mongodb';
import { decryptJson, encryptJson } from './crypto';
import { StoreError } from './types';

const COLLECTION = 'store_sms_challenges';
const TIMEOUT_MS = 200_000;
const MAX_CODES = 5;

interface Challenge {
  _id: string;
  id: string;
  status: 'starting' | 'waiting' | 'checking' | 'linked' | 'expired';
  expiresAt: Date;
  submissions: number;
  attempt?: { id: string; encryptedCode?: string; rejected?: true };
}

const challenges = (db: Db) => db.collection<Challenge>(COLLECTION);
const expired = () => new StoreError('The code request expired. Ask for a new code.', 'STORE_LOGIN_FAILED');
const scope = (owner: string, id: string, attempt: string) => `store-sms:${owner}:${id}:${attempt}`;

/** Only the browser waiting on the store page processes the code, even if another instance receives it. */
export async function serveSmsChallenge(db: Db, owner: string, key: Buffer, work: {
  send: () => Promise<void>;
  ready: () => void;
  verify: (code: string) => Promise<void>;
  save: () => Promise<() => Promise<void>>;
}, pollingMs = 900): Promise<void> {
  const coll = challenges(db);
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + TIMEOUT_MS);
  const current = { _id: owner, id };
  await coll.createIndex({ expiresAt: 1 }, { name: 'store_sms_expiry', expireAfterSeconds: 0 });
  try {
    await coll.replaceOne({
      _id: owner,
      $or: [{ status: { $nin: ['starting', 'checking'] } }, { expiresAt: { $lte: new Date() } }]
    }, { ...current, status: 'starting', expiresAt, submissions: 0 }, { upsert: true });
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      throw new StoreError('A code request is already in progress.', 'STORE_BUSY');
    }
    throw error;
  }
  try {
    await work.send();
    const started = await coll.updateOne(current, { $set: { status: 'waiting' } });
    if (!started.matchedCount) throw expired();
    work.ready();
    while (Date.now() < expiresAt.getTime()) {
      const request = await coll.findOneAndUpdate(
        { ...current, status: 'checking', 'attempt.encryptedCode': { $exists: true } },
        { $unset: { 'attempt.encryptedCode': '' } }, { returnDocument: 'before' }
      );
      const attempt = request?.attempt;
      if (!attempt?.encryptedCode) {
        if (!await coll.countDocuments(current, { limit: 1 })) return;
        await delay(pollingMs);
        continue;
      }
      const code = decryptJson<string>(attempt.encryptedCode, key, scope(owner, id, attempt.id));
      try {
        await work.verify(code);
      } catch (error) {
        if (!(error instanceof StoreError) || error.code !== 'STORE_LOGIN_FAILED') throw error;
        await coll.updateOne(current, { $set: { status: 'waiting', 'attempt.rejected': true } });
        continue;
      }
      if (!await coll.countDocuments(current, { limit: 1 })) return;
      const undo = await work.save();
      const finished = await coll.updateOne(current, { $set: { status: 'linked' } });
      if (!finished.matchedCount) await undo();
      return;
    }
  } finally {
    await coll.updateOne({ ...current, status: { $ne: 'linked' } }, { $set: { status: 'expired' }, $unset: { attempt: '' } });
  }
}

export async function submitStoreSmsCode(db: Db, owner: string, key: Buffer, code: string, signal?: AbortSignal, pollingMs = 450): Promise<void> {
  const coll = challenges(db);
  const challenge = await coll.findOne({ _id: owner, expiresAt: { $gt: new Date() } });
  if (!challenge || challenge.status === 'expired' || challenge.status === 'starting') throw expired();
  if (challenge.status === 'linked') return;
  const { id } = challenge;
  const attemptId = randomUUID();
  const claim = await coll.updateOne(
    { _id: owner, id, status: 'waiting', submissions: { $lt: MAX_CODES }, expiresAt: { $gt: new Date() } },
    { $set: { status: 'checking', attempt: { id: attemptId, encryptedCode: encryptJson(code, key, scope(owner, id, attemptId)) } }, $inc: { submissions: 1 } }
  );
  if (!claim.matchedCount) {
    if (challenge.status === 'checking') throw new StoreError('A code is already being checked.', 'STORE_BUSY');
    throw expired();
  }
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const result = await coll.findOne({ _id: owner, id }, { projection: { status: 1, 'attempt.id': 1, 'attempt.rejected': 1 } });
    if (!result || result.status === 'expired') throw expired();
    if (result.attempt?.id !== attemptId) throw expired();
    if (result.status === 'linked') return;
    if (result.attempt.rejected) throw new StoreError('Rami Levy did not accept this code. Check the code and try again.', 'STORE_LOGIN_FAILED');
    await delay(pollingMs, undefined, { signal });
  }
  throw new StoreError('Code verification is still in progress. Wait and check again.', 'STORE_BUSY');
}

export async function cancelStoreSmsChallenge(db: Db, owner: string): Promise<void> {
  await challenges(db).deleteOne({ _id: owner });
}
