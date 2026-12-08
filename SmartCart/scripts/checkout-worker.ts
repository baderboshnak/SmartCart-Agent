import { setTimeout as delay } from 'node:timers/promises';
import { closeStoreBrowser } from '@/lib/checkout/browser';
import { parseSessionKey } from '@/lib/checkout/crypto';
import { logCheckoutFailure } from '@/lib/checkout/diagnostics';
import { isStoreRetailer } from '@/lib/checkout/types';
import { prepareWorkerJournal } from '@/lib/checkout/worker-journal';
import { readWorkerKey } from '@/lib/checkout/worker-protocol';
import { createCheckoutWorker } from '@/lib/checkout/worker-server';
import { getDb, getMongoClient, pingDatabase } from '@/lib/db/mongodb';
import { getCheckoutConfig, loadEnvFileForScripts } from '@/lib/env';
import { ConfigurationError } from '@/lib/shared/errors';

loadEnvFileForScripts();

if (process.env.VERCEL === '1') throw new Error('The checkout worker requires a persistent Node.js host.');
const config = getCheckoutConfig();
if (!config.enabled) throw new ConfigurationError('Set SMARTCART_CHECKOUT_ENABLED to true on the checkout worker.');
parseSessionKey(config.sessionKey);
const key = readWorkerKey();
const diagnosticKey = process.env.SMARTCART_CHECKOUT_DIAGNOSTIC_KEY ? readWorkerKey('SMARTCART_CHECKOUT_DIAGNOSTIC_KEY') : undefined;
if (diagnosticKey?.equals(key)) throw new Error('Use separate checkout service and diagnostic signing keys.');
const configuredRetailers = (process.env.SMARTCART_CHECKOUT_AUTHORIZED_RETAILERS ?? '').split(',').map(value => value.trim()).filter(Boolean);
const retailers = [...new Set(configuredRetailers.filter(isStoreRetailer))];
if (configuredRetailers.some(value => !isStoreRetailer(value))) throw new Error('SMARTCART_CHECKOUT_AUTHORIZED_RETAILERS contains an unknown retailer.');
const port = Number(process.env.PORT ?? '8080');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is invalid.');

let health: { database: boolean; browser: boolean; chromium?: string } = { database: false, browser: false };
let journalReady = false;
let stopped = false;
const worker = createCheckoutWorker({ db: getDb, key, diagnosticKey, retailers,
  maxOperations: config.maxBrowsers, readiness: () => health });
worker.server.listen(port, process.env.HOST ?? '127.0.0.1', () => {
  console.info('[checkout] worker listening', { port, retailers });
});

void (async () => {
  while (!stopped) {
    const [database, browser] = await Promise.allSettled([
      (async () => {
        const db = await getDb();
        await pingDatabase(db);
        if (!journalReady) {
          await prepareWorkerJournal(db);
          journalReady = true;
        }
      })(),
      worker.browserCheck()
    ]);
    if (database.status === 'rejected') logCheckoutFailure('readiness.database', database.reason);
    if (browser.status === 'rejected') logCheckoutFailure('readiness.browser', browser.reason);
    const next = { database: database.status === 'fulfilled', browser: browser.status === 'fulfilled',
      ...(browser.status === 'fulfilled' ? browser.value : {}) };
    if (health.database !== next.database || health.browser !== next.browser) console.info('[checkout] readiness', next);
    health = next;
    await delay(15_000, undefined, { ref: false });
  }
})();

function shutdown() {
  if (stopped) return;
  stopped = true;
  worker.drain();
  const deadline = setTimeout(() => { void closeStoreBrowser().finally(() => process.exit(1)); }, 25_000);
  deadline.unref();
  worker.server.close(async () => {
    await closeStoreBrowser().catch(error => logCheckoutFailure('shutdown.browser', error));
    if (health.database) await getMongoClient().then(client => client.close()).catch(error => logCheckoutFailure('shutdown.database', error));
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
