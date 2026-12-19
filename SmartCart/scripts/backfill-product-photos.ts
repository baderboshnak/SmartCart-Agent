import { setTimeout as delay } from 'node:timers/promises';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import { CATALOG_RECORD_PROJECTION } from '@/lib/catalog/normalize';
import { backfillSupplierPhotos } from '@/lib/catalog/supplier-products';
import { collections } from '@/lib/db/mongodb';
import { openScriptDatabase, parseArgs, runScript, stringFlag } from './lib/cli';

const BATCH_SIZE = 24;

runScript(async () => {
  const { flags } = parseArgs();
  const retailer = stringFlag(flags, 'retailer');
  const after = stringFlag(flags, 'after');
  const limit = Number(stringFlag(flags, 'limit'));
  const stores = PRODUCTION_STORES.filter(store => !retailer || store.startsWith(`${retailer}:`));
  if (!stores.length || (flags.has('retailer') && !retailer)) throw new Error('Choose a configured retailer.');
  if (flags.has('limit') && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer.');
  if (flags.has('after') && (!retailer || !after?.startsWith(`${stores[0]}:`))) {
    throw new Error('--after requires --retailer and the last product ID from that retailer.');
  }

  const { client, db } = await openScriptDatabase(stringFlag(flags, 'db'));
  try {
    for (const storeKey of stores) {
      let lastId = after;
      let examined = 0;
      let lookedUp = 0;
      let saved = 0;
      while (!flags.has('limit') || examined < limit) {
        const size = flags.has('limit') ? Math.min(BATCH_SIZE, limit - examined) : BATCH_SIZE;
        const rows = await collections.products(db).find({ storeKey, 'catalog.inactive': null,
          ...(lastId && { _id: { $gt: lastId } }) }, { projection: CATALOG_RECORD_PROJECTION })
          .sort({ _id: 1 }).limit(size).toArray();
        if (!rows.length) break;
        const result = await backfillSupplierPhotos(db, rows as unknown as CatalogRecord[]);
        examined += rows.length;
        lookedUp += result.lookedUp;
        saved += result.saved;
        lastId = rows.at(-1)!._id;
        if (examined % (BATCH_SIZE * 20) === 0) console.log(`${storeKey} examined=${examined} saved=${saved} last=${lastId}`);
        if (result.lookedUp) await delay(1_000);
      }
      console.log(`${storeKey} examined=${examined} lookedUp=${lookedUp} saved=${saved} last=${lastId ?? '(none)'}`);
    }
  } finally {
    await client.close();
  }
});
