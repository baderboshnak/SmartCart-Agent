import { normalizedBarcode } from './barcodes';
import {
  listCarrefourFiles, listCerberusFiles, listLaibcatalogFiles, listShufersalFiles, readPublishedXml, type CerberusAccount, type PublishedFile
} from './published-file-sources';

// Which of the published files belong to a store, and what their names say about them.

export type { PublishedFile };

/** The file a price or a sale came from. Versions are file times, so a later one sorts last. */
export interface PublishedSource {
  name: string;
  version: string;
  date: string;
}

interface StoreFile extends PublishedFile, PublishedSource {
  /** Every product or sale of the store; other files hold only the changes since. */
  full: boolean;
}

const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayStamp = (date: Date) => day.format(date).replaceAll('-', '');
// The Carrefour Group portal numbers the files of its online stores differently from the branches inside its price lists.
const CARREFOUR_GROUP_FILES: Readonly<Record<string, string>> = { carrefour: '471', bitan: '472', quik: '473' };
const CERBERUS_ACCOUNTS: Readonly<Record<string, CerberusAccount>> = {
  keshet_teamim: 'Keshet', rami_levy: 'RamiLevi', tiv_taam: 'TivTaam', politzer: 'politzer'
};
/** Since late December 2026 Rami Levy publishes its online store under sub-chain 003; the catalog knows it as 001. */
const RAMI_LEVY_ONLINE_SUBCHAIN = '003';
const publishedSubchains = (retailer: string, subchain: string) =>
  retailer === 'rami_levy' ? [subchain, RAMI_LEVY_ONLINE_SUBCHAIN] : [subchain];
/** Files of one branch downloaded side by side. One after another, a branch with hourly files took over 45 seconds. */
const PARALLEL_DOWNLOADS = 4;
/** Files older than this say nothing about today's prices. */
const RECENT_DAYS = 2;

/** What a price ("price") or sale ("promo") file name says, or null when it belongs to another store or kind. */
export function storeFileDetails(name: string, storeKey: string, kind: 'price' | 'promo'): (PublishedSource & { full: boolean }) | null {
  const [retailer, chain, subchain, store] = storeKey.split(':');
  const publishedStore = CARREFOUR_GROUP_FILES[retailer!] ?? store;
  const subchains = publishedSubchains(retailer!, subchain!).join('|');
  const branch = retailer === 'rami_levy' ? `(?:(?:${subchains})-)?${publishedStore}` : `(?:${subchains})-${publishedStore}`;
  const match = new RegExp(`^${kind}(full)?${chain}-${branch}-(\\d{8})-?(\\d{4}|\\d{6})\\.(?:gz|xml)$`, 'iu').exec(name);
  if (!match) return null;
  const [, full, date, time] = match;
  return { name, full: Boolean(full), version: `${date}${time!.padEnd(6, '0')}${full ? '0' : '1'}`,
    date: `${date!.slice(0, 4)}-${date!.slice(4, 6)}-${date!.slice(6)}` };
}

/** When a file with this version was published, on the clock in Israel. */
export const versionTime = (version: string) =>
  `${version.slice(0, 4)}-${version.slice(4, 6)}-${version.slice(6, 8)}T${version.slice(8, 10)}:${version.slice(10, 12)}:${version.slice(12, 14)}`;

/** The price and sale files a store's chain offers now, mixed with those of its other branches. */
export async function listStoreFiles(storeKey: string, now: Date): Promise<PublishedFile[]> {
  const [retailer, chain, subchain, store] = storeKey.split(':');
  switch (retailer) {
    case 'carrefour': case 'bitan': case 'quik': return listCarrefourFiles();
    case 'keshet_teamim': case 'tiv_taam': case 'politzer':
      return listCerberusFiles(CERBERUS_ACCOUNTS[retailer]!, [`${chain}-${subchain}-${store}-`]);
    case 'rami_levy': {
      const dates = [...new Set([0, 1, 2].map(offset => dayStamp(new Date(now.getTime() - offset * 86_400_000))))];
      return listCerberusFiles(CERBERUS_ACCOUNTS[retailer]!, dates.map(date => `-${store}-${date}`));
    }
    case 'victory': case 'mahsanei_hashuk': case 'het_cohen': return listLaibcatalogFiles(chain!);
    // Its portal has a page for prices, full price lists, sales and full sale lists.
    case 'shufersal': return (await Promise.all([1, 2, 3, 4].map(category => listShufersalFiles(store!, category)))).flat();
    default: return [];
  }
}

/** The store's price or sale files of the last days, oldest first. */
export function recentStoreFiles(listing: PublishedFile[], storeKey: string, kind: 'price' | 'promo', now: Date): StoreFile[] {
  const recent = dayStamp(new Date(now.getTime() - RECENT_DAYS * 86_400_000)), today = dayStamp(now);
  return [...new Map(listing.map(file => [file.name, file])).values()].flatMap(file => {
    const details = storeFileDetails(file.name, storeKey, kind);
    const date = details?.version.slice(0, 8);
    return details && date! >= recent && date! <= today ? [{ ...details, download: file.download }] : [];
  }).sort((a, b) => a.version.localeCompare(b.version));
}

/** Throws unless a downloaded file says it is about this store. */
export function assertStoreFile(ids: readonly unknown[], storeKey: string): void {
  const [retailer, chain, subchain, store] = storeKey.split(':');
  const branch = [[chain!], publishedSubchains(retailer!, subchain!), [store!, CARREFOUR_GROUP_FILES[retailer!] ?? store!]];
  if (!ids.every((id, index) => typeof id === 'string' && /^\d+$/u.test(id) &&
    branch[index]!.some(number => normalizedBarcode(id) === normalizedBarcode(number)))) {
    throw new Error('The published file belongs to another branch.');
  }
}

/** The text of each file, in the given order. */
export async function* downloadStoreFiles(files: StoreFile[]): AsyncGenerator<{ file: StoreFile; xml: string }> {
  for (let offset = 0; offset < files.length; offset += PARALLEL_DOWNLOADS) {
    yield* await Promise.all(files.slice(offset, offset + PARALLEL_DOWNLOADS)
      .map(async file => ({ file, xml: await readPublishedXml(await file.download()) })));
  }
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

/** One line of text as the list means it, or undefined when it has none. */
export function listedText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/&(amp|quot|apos|lt|gt);/gu, (_, entity: string) => ENTITIES[entity]!).replace(/\s+/gu, ' ').trim();
  return text || undefined;
}
