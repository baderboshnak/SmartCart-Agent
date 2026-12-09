import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { validateCatalogRecords } from '@/lib/catalog/import';
import { parseArgs, runScript, stringFlag } from './lib/cli';
import { parsePublishedPrices } from './lib/published-prices';

runScript(async () => {
  const { flags } = parseArgs();
  const input = stringFlag(flags, 'source');
  const output = stringFlag(flags, 'output');
  const retailer = stringFlag(flags, 'retailer') ?? 'keshet_teamim';
  if (!input || !output) {
    console.log('Usage: npm run catalog:price-full -- --retailer <id> --source <PriceFull.gz or .xml> --output <catalog.json>');
    return 2;
  }
  const filename = basename(input);
  const validated = validateCatalogRecords(parsePublishedPrices(await readFile(resolve(input)), filename, retailer));
  if (validated.rejected.length > validated.conflictingDuplicateIds.length || !validated.records.length) {
    throw new Error(`The ${retailer} price file contains invalid records or no usable offers.`);
  }
  if (validated.conflictingDuplicateIds.length) {
    console.warn(`Excluded ${validated.conflictingDuplicateIds.length} conflicting product codes in ${retailer}.`);
  }
  await writeFile(resolve(output), JSON.stringify(validated.records) + '\n', { encoding: 'utf8', flag: 'wx' });
  console.log(`Exported ${validated.records.length} validated ${retailer} offers to ${resolve(output)}`);
});
