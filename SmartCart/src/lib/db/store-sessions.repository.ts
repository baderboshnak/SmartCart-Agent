import type { Db } from 'mongodb';
import { collections } from '@/lib/db/mongodb';
import type { StoreRetailer } from '@/lib/checkout/types';

export const STORE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A customer's login to a store website: the browser cookies and storage, encrypted
 * (src/lib/checkout/crypto.ts). Passwords are never stored.
 */
export interface StoreSessionDocument {
  _id: string;
  sessionId: string;
  retailer: StoreRetailer;
  account: string;
  encryptedState: string;
  connectedAt: Date;
  updatedAt: Date;
  expiresAt: Date;
}

export const storeSessionId = (sessionId: string, retailer: StoreRetailer) => `${sessionId}:${retailer}`;

export async function getStoreSession(db: Db, sessionId: string, retailer: StoreRetailer): Promise<StoreSessionDocument | null> {
  return collections.storeSessions(db).findOne({ _id: storeSessionId(sessionId, retailer), expiresAt: { $gt: new Date() } });
}

export async function listStoreSessions(db: Db, sessionId: string): Promise<StoreSessionDocument[]> {
  return collections.storeSessions(db).find({ sessionId, expiresAt: { $gt: new Date() } }, { projection: { encryptedState: 0 } }).toArray();
}

export async function saveStoreSession(
  db: Db,
  input: { sessionId: string; retailer: StoreRetailer; account: string; encryptedState: string }
): Promise<void> {
  const now = new Date();
  await collections.storeSessions(db).updateOne(
    { _id: storeSessionId(input.sessionId, input.retailer) },
    {
      $set: {
        sessionId: input.sessionId,
        retailer: input.retailer,
        encryptedState: input.encryptedState,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + STORE_SESSION_TTL_MS),
        account: input.account,
        connectedAt: now
      }
    },
    { upsert: true }
  );
}

/** A transfer may refresh the login it used while the user unlinks or connects a different account. */
export async function refreshStoreSession(db: Db, id: string, previousState: string, encryptedState: string): Promise<void> {
  const now = new Date();
  await collections.storeSessions(db).updateOne(
    { _id: id, encryptedState: previousState },
    { $set: { encryptedState, updatedAt: now, expiresAt: new Date(now.getTime() + STORE_SESSION_TTL_MS) } }
  );
}

export async function deleteStoreSession(db: Db, sessionId: string, retailer: StoreRetailer, encryptedState?: string): Promise<void> {
  await collections.storeSessions(db).deleteOne({ _id: storeSessionId(sessionId, retailer), ...(encryptedState !== undefined ? { encryptedState } : {}) });
}
