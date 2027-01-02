/**
 * Read the stores' published price and sale lists now, as the running app does every 15 minutes:
 * new prices, products, names, sizes and sales. Safe to rerun.
 *   npm run catalog:refresh                                                (every offered store)
 *   npm run catalog:refresh -- --store carrefour:7290055700007:001:530     (one store)
 * Exits with code 1 when a store could not be read.
 */
import { linkProducts } from '@/lib/catalog/link-products';
import { refreshPublishedPrices, refreshStore } from '@/lib/catalog/refresh-prices';
import { openScriptDatabase, parseArgs, runScript, stringFlag } from './lib/cli';

runScript(async () => {
  const { flags } = parseArgs();
  const storeKey = stringFlag(flags, 'store');
  const { client, db, dbName } = await openScriptDatabase(stringFlag(flags, 'db'));
  try {
    console.log(`Updating ${storeKey ?? 'every store'} in database "${dbName}"`);
    const reports = storeKey ? [await refreshStore(db, storeKey)] : await refreshPublishedPrices(db);
    if (storeKey) await linkProducts(db);
    for (const { storeKey: store, status, reason, added = 0, changed = 0, hidden = 0, sales = 0, missing } of reports) {
      console.log(`  ${store}: ${status === 'skipped' ? 'skipped, it was read less than 15 minutes ago' : status === 'failed' ? `FAILED: ${reason}` :
        `${added} new, ${changed} changed, ${hidden} no longer sold, ${sales} with other sales${missing ? `; ${missing} are missing from the list, too many to believe` : ''}`}`);
    }
    return reports.some(report => report.status === 'failed') ? 1 : 0;
  } finally {
    await client.close();
  }
});
