import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { validateCatalogRecords } from '@/lib/catalog/import';
import { parseArgs, runScript, stringFlag } from './lib/cli';
import { parseKeshetPrices } from './lib/keshet-prices';

runScript(async () => {
  const { flags } = parseArgs();
  const input = stringFlag(flags, 'source');
  const output = stringFlag(flags, 'output');
  if (!input || !output) {
    console.log('Usage: npm run catalog:keshet -- --source <PriceFull.gz or .xml> --output <catalog.json>');
    return 2;
  }
  const filename = basename(input);
  const validated = validateCatalogRecords(parseKeshetPrices(await readFile(resolve(input)), filename));
  if (validated.rejected.length || validated.conflictingDuplicateIds.length) {
    throw new Error(`Keshet Teamim price file contains ${validated.rejected.length} invalid records and ${validated.conflictingDuplicateIds.length} conflicting identifiers.`);
  }
  await writeFile(resolve(output), JSON.stringify(validated.records) + '\n', { encoding: 'utf8', flag: 'wx' });
  console.log(`Exported ${validated.records.length} validated Keshet Teamim offers to ${resolve(output)}`);
});
