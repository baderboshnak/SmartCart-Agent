import type { Db } from 'mongodb';
import { collections } from '@/lib/db/mongodb';
import type { StoreDocument } from '@/lib/shared/types';
import { activeStoreKeys, isActiveStore } from '@/lib/catalog/production-stores';

export async function findStores(db: Db): Promise<StoreDocument[]> {
  const keys = activeStoreKeys();
  return collections.stores(db).find(keys ? { _id: { $in: keys } } : {}).sort({ retailer: 1, storeId: 1 }).limit(500).toArray();
}

export async function findStoresByKeys(db: Db, keys: string[]): Promise<Map<string, StoreDocument>> {
  const active = [...new Set(keys.filter(isActiveStore))];
  if (!active.length) return new Map();
  const rows = await collections.stores(db).find({ _id: { $in: active } }).toArray();
  return new Map(rows.map(row => [row._id, row]));
}
