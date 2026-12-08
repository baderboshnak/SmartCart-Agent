import { isStoreRetailer } from '@/lib/checkout/types';
import { diagnoseCheckoutWorker } from '@/lib/checkout/worker-client';
import { loadEnvFileForScripts } from '@/lib/env';
import { toPublicError } from '@/lib/shared/errors';

loadEnvFileForScripts();
const retailer = process.argv[2];
if (retailer && !isStoreRetailer(retailer)) throw new Error('Use rami_levy or shufersal, or omit the retailer for runtime readiness.');
try {
  console.log(JSON.stringify(await diagnoseCheckoutWorker(retailer as 'rami_levy' | 'shufersal' | undefined), null, 2));
} catch (error) {
  console.error(JSON.stringify(toPublicError(error)));
  process.exitCode = 1;
}
