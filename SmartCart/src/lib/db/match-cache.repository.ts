import type { Db } from 'mongodb';
import type { MatchDecision, RequestReading } from '@engine/smartcart-matcher.mjs';
import { COLLECTIONS, collections } from '@/lib/db/mongodb';

export const MATCH_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

interface SavedAnswer {
  _id: string;
  itemKey: string;
  model: string;
  createdAt: Date;
  expiresAt: Date;
}

/**
 * A validated matcher decision for one key: the item's constraints, the product fields the
 * matcher judges (name, manufacturer, package) and the model. Products of several stores with
 * the same fields share it, and a price or date change keeps the key. Cached decisions are
 * re-validated deterministically before reuse.
 */
export interface MatchCacheDocument extends SavedAnswer {
  decision: MatchDecision;
}

/** Gemini's reading of a request, kept beside the decisions made with it. */
interface SavedReading extends SavedAnswer {
  reading: RequestReading;
}

const readingId = (itemKey: string) => `reading:${itemKey}`;
const savedReadings = (db: Db) => db.collection<SavedReading>(COLLECTIONS.matchCache);

export async function getCachedDecisions(db: Db, keys: string[]): Promise<Map<string, MatchCacheDocument>> {
  if (!keys.length) return new Map();
  const rows = await collections.matchCache(db).find({ _id: { $in: keys }, expiresAt: { $gt: new Date() } }).toArray();
  return new Map(rows.map(row => [row._id, row]));
}

export async function saveCachedDecisions(db: Db, entries: MatchCacheDocument[]): Promise<void> {
  if (!entries.length) return;
  await collections.matchCache(db).bulkWrite(
    entries.map(entry => ({ replaceOne: { filter: { _id: entry._id }, replacement: entry, upsert: true } })),
    { ordered: false }
  );
}

export async function getSavedReading(db: Db, itemKey: string): Promise<RequestReading | null> {
  return (await savedReadings(db).findOne({ _id: readingId(itemKey), expiresAt: { $gt: new Date() } }))?.reading ?? null;
}

export async function saveReading(db: Db, itemKey: string, model: string, reading: RequestReading): Promise<void> {
  const now = new Date();
  await savedReadings(db).replaceOne({ _id: readingId(itemKey) },
    { itemKey, model, reading, createdAt: now, expiresAt: new Date(now.getTime() + MATCH_CACHE_TTL_MS) }, { upsert: true });
}
