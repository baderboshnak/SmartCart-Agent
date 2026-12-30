import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import { CATALOG_RECORD_PROJECTION } from '@/lib/catalog/normalize';
import { backfillSupplierPhotos } from '@/lib/catalog/supplier-products';
import { collections } from '@/lib/db/mongodb';
import { openScriptDatabase, parseArgs, runScript, stringFlag } from './lib/cli';

const BATCH_SIZE = 24;
const RESCAN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;

type Checkpoint = {
  _id: string;
  owner?: string;
  leaseUntil?: Date;
  lastId?: string;
  examined?: number;
  lookedUp?: number;
  saved?: number;
  completedAt?: Date;
};

runScript(async () => {
  const { flags } = parseArgs();
  const retailer = stringFlag(flags, 'retailer');
  const after = stringFlag(flags, 'after');
  const limit = Number(stringFlag(flags, 'limit'));
  const resume = flags.has('resume');
  const minutes = Number(stringFlag(flags, 'minutes') ?? (resume ? '25' : 'Infinity'));
  const stores = PRODUCTION_STORES.filter(store => !retailer || store.startsWith(`${retailer}:`));
  if (!stores.length || (flags.has('retailer') && !retailer)) throw new Error('Choose a configured retailer.');
  if (flags.has('limit') && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer.');
  if (flags.has('after') && (!retailer || !after?.startsWith(`${stores[0]}:`))) {
    throw new Error('--after requires --retailer and the last product ID from that retailer.');
  }
  if (after && resume) throw new Error('Use either --after or --resume.');
  if (flags.has('minutes') && (!Number.isSafeInteger(minutes) || minutes < 1)) throw new Error('--minutes must be a positive integer.');

  const { client, db } = await openScriptDatabase(stringFlag(flags, 'db'));
  const checkpoints = db.collection<Checkpoint>('catalog_photo_backfill');
  const owner = randomUUID();
  const finishBy = Date.now() + minutes * 60_000;
  const shufersal = stores.filter(key => key.startsWith('shufersal:'));
  const ramiLevy = ['rami_levy', 'keshet_teamim', 'carrefour']
    .flatMap(chain => stores.filter(key => key.startsWith(`${chain}:`)));

  async function scanStore(storeKey: string, pauseMs: number): Promise<void> {
    const previous = resume ? await checkpoints.findOne({ _id: storeKey }) : null;
    const completedAt = previous?.completedAt?.getTime();
    if (completedAt && Date.now() - completedAt < RESCAN_INTERVAL_MS) return;
    let lastId = after ?? (completedAt ? undefined : previous?.lastId);
    let examined = completedAt ? 0 : previous?.examined ?? 0;
    let lookedUp = completedAt ? 0 : previous?.lookedUp ?? 0;
    let saved = completedAt ? 0 : previous?.saved ?? 0;
    const start = examined;
    let finished = false;
    while (Date.now() < finishBy && (!flags.has('limit') || examined - start < limit)) {
      const size = flags.has('limit') ? Math.min(BATCH_SIZE, limit - (examined - start)) : BATCH_SIZE;
      const rows = await collections.products(db).find({ storeKey, 'catalog.inactive': null,
        ...(lastId && { _id: { $gt: lastId } }) }, { projection: CATALOG_RECORD_PROJECTION })
        .sort({ _id: 1 }).limit(size).toArray();
      if (!rows.length) {
        finished = true;
        break;
      }
      const result = await backfillSupplierPhotos(db, rows as unknown as CatalogRecord[]);
      examined += rows.length;
      lookedUp += result.lookedUp;
      saved += result.saved;
      lastId = rows.at(-1)!._id;
      if (resume) await checkpoints.updateOne({ _id: storeKey }, {
        $set: { lastId, examined, lookedUp, saved }, $unset: { completedAt: '' }
      }, { upsert: true });
      if (rows.length < size) {
        finished = true;
        break;
      }
      if (examined % (BATCH_SIZE * 20) === 0) console.log(`${storeKey} examined=${examined} saved=${saved} last=${lastId}`);
      if (result.lookedUp) await delay(pauseMs);
    }
    if (resume && finished) await checkpoints.updateOne({ _id: storeKey }, {
      $set: { examined, lookedUp, saved, completedAt: new Date() }
    }, { upsert: true });
    console.log(`${storeKey} ${finished ? 'completed' : 'paused'} examined=${examined} lookedUp=${lookedUp} saved=${saved} last=${lastId ?? '(none)'}`);
  }

  async function scanSource(source: string, keys: string[], pauseMs: number): Promise<void> {
    try {
      for (const key of keys) {
        if (Date.now() >= finishBy) break;
        await scanStore(key, pauseMs);
      }
    } catch (error) {
      console.error(`${source} paused. ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }

  let leased = false;
  try {
    if (resume) {
      await checkpoints.updateOne({ _id: 'worker' }, { $setOnInsert: { leaseUntil: new Date(0) } }, { upsert: true });
      leased = Boolean(await checkpoints.findOneAndUpdate({ _id: 'worker', leaseUntil: { $lte: new Date() } },
        { $set: { owner, leaseUntil: new Date(finishBy + 120_000) } }));
      if (!leased) {
        console.log('A photo backfill is already running.');
        return;
      }
    }
    await Promise.all([scanSource('Shufersal', shufersal, 1_000), scanSource('Rami Levy', ramiLevy, 2_000)]);
    return process.exitCode === 1 ? 1 : 0;
  } finally {
    try {
      if (leased) await checkpoints.updateOne({ _id: 'worker', owner }, { $set: { leaseUntil: new Date(0) }, $unset: { owner: '' } });
    } finally {
      await client.close();
    }
  }
});
