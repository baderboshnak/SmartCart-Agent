import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { normalizedBarcode } from './bundle-promotions';
import { listCarrefourFiles, listCerberusFiles, listShufersalFiles, readPublishedXml, type PublishedFile } from './published-file-sources';

interface PriceFile extends PublishedFile {
  full: boolean;
  version: string;
  date: string;
}

export interface PublishedPrice {
  priceIls: number;
  weighted: boolean;
  reference?: { family: 'mass' | 'volume'; amount: number };
  updatedAt?: string;
  source: Pick<PriceFile, 'name' | 'version' | 'date'>;
}

export type PublishedPriceUpdate = PublishedPrice | { inactive: true; source: PublishedPrice['source'] };

const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayStamp = (date: Date) => day.format(date).replaceAll('-', '');
const parser = new XMLParser({ parseTagValue: false, processEntities: false });

export function publishedPriceFileDetails(name: string, storeKey: string): Omit<PriceFile, 'download'> | null {
  const [retailer, chain, subchain, store] = storeKey.split(':');
  const publishedStore = retailer === 'carrefour' ? '471' : store;
  const branch = retailer === 'rami_levy' ? `(?:${subchain}-)?${publishedStore}` : `${subchain}-${publishedStore}`;
  const match = new RegExp(`^price(full)?${chain}-${branch}-(\\d{8})-?(\\d{4}|\\d{6})\\.(?:gz|xml)$`, 'iu').exec(name);
  if (!match) return null;
  const [, full, date, time] = match;
  return { name, full: Boolean(full), version: `${date}${time!.padEnd(6, '0')}${full ? '0' : '1'}`,
    date: `${date!.slice(0, 4)}-${date!.slice(4, 6)}-${date!.slice(6)}` };
}

const massScales = new Map([['kg', 1000], ['קילוגרם', 1000], ['ק"ג', 1000], ['g', 1], ['גרם', 1]]);
const volumeScales = new Map([['l', 1000], ['ליטר', 1000], ['ml', 1], ['מיליליטר', 1], ['מ"ל', 1]]);

export function priceReference(amount: number, unit: string | undefined): PublishedPrice['reference'] {
  const value = unit?.trim().replaceAll('״', '"') ?? '';
  const mass = massScales.get(value), volume = volumeScales.get(value);
  if (!(Number.isFinite(amount) && amount > 0)) return undefined;
  if (mass) return { family: 'mass', amount: amount * mass };
  if (volume) return { family: 'volume', amount: amount * volume };
  return undefined;
}

export function parsePublishedPriceUpdates(xml: string, storeKey: string, source: PublishedPrice['source']) {
  if (/<!DOCTYPE/iu.test(xml)) throw new Error('Unexpected document type in the price file.');
  const { Root: root } = parser.parse(xml);
  const [, chain, subchain, store] = storeKey.split(':');
  const ids = [root?.ChainID ?? root?.ChainId, root?.SubChainID ?? root?.SubChainId, root?.StoreID ?? root?.StoreId];
  if (!ids.every((id, index) => typeof id === 'string' && /^\d+$/u.test(id) &&
    normalizedBarcode(id) === normalizedBarcode([chain, subchain, store][index]!))) {
    throw new Error('The price file belongs to another branch.');
  }
  const items = root?.Items?.Item;
  const rows: Array<Record<string, string>> = Array.isArray(items) ? items : items ? [items] : [];
  if (!rows.length || !/<\/Root>\s*$/u.test(xml)) throw new Error('The published price file is incomplete.');

  const prices = new Map<string, PublishedPriceUpdate | null>();
  for (const row of rows) {
    if (typeof row.ItemCode !== 'string' || !/^\d{1,18}$/u.test(row.ItemCode)) continue;
    const code = normalizedBarcode(row.ItemCode);
    const cents = Math.round(Number(row.ItemPrice) * 100);
    const weighted = row.bIsWeighted === '1';
    const reference = weighted ? priceReference(Number(row.Quantity), row.UnitQty) : undefined;
    const updatedAt = row.PriceUpdateTime ?? row.PriceUpdateDate;
    const eligible = Number.isSafeInteger(cents) && cents > 0 && cents <= 100_000_000 &&
      ['0', '1'].includes(row.bIsWeighted ?? '') && ['', '1'].includes(row.ItemStatus ?? '') && (!weighted || reference);
    const price: PublishedPriceUpdate | null = row.ItemStatus === '0' ? { inactive: true, source } : eligible ? { priceIls: cents / 100, weighted, reference, source,
      updatedAt: typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt)) ? updatedAt : undefined } : null;
    const existing = prices.get(code);
    if (existing === undefined || (existing && price && (
      ('inactive' in existing && 'inactive' in price) ||
      (!('inactive' in existing) && !('inactive' in price) && existing.priceIls === price.priceIls &&
        existing.weighted === price.weighted && existing.reference?.family === price.reference?.family &&
        existing.reference?.amount === price.reference?.amount)))) prices.set(code, price);
    else prices.set(code, null);
  }
  if (!prices.size) throw new Error('The published price file has no product codes.');
  return prices;
}

async function listPriceFiles(storeKey: string, now: Date, signal: AbortSignal) {
  const [retailer, chain, subchain, store] = storeKey.split(':');
  switch (retailer) {
    case 'carrefour': return listCarrefourFiles(signal);
    case 'keshet_teamim': return listCerberusFiles('Keshet', [`${chain}-${subchain}-${store}-`], signal);
    case 'rami_levy': {
      const dates = [...new Set([0, 1, 2].map(offset => dayStamp(new Date(now.getTime() - offset * 86_400_000))))];
      return listCerberusFiles('RamiLevi', dates.map(date => `-${store}-${date}`), signal);
    }
    case 'shufersal': {
      const files = await Promise.all([1, 2].map(category => listShufersalFiles(store!, category, signal)));
      return files.flat();
    }
    default: return [];
  }
}

export async function readPublishedPriceUpdates(storeKey: string, version: string, now = new Date()) {
  const signal = AbortSignal.timeout(45_000);
  const listing = await listPriceFiles(storeKey, now, signal);
  const recent = dayStamp(new Date(now.getTime() - 2 * 86_400_000));
  const today = dayStamp(now);
  const files = [...new Map(listing.map(file => [file.name, file])).values()]
    .flatMap(file => {
      const details = publishedPriceFileDetails(file.name, storeKey);
      return details ? [{ ...details, download: file.download }] : [];
    })
    .filter(file => file.version.slice(0, 8) >= recent && file.version.slice(0, 8) <= today)
    .sort((a, b) => a.version.localeCompare(b.version));
  const full = files.findLast(file => file.full);
  if (!full && !version) throw new Error('No recent full price list for this branch.');
  const minimum = full?.version ?? version;
  const selected = files.filter(file => (file === full || !file.full) && file.version >= minimum && file.version > version);
  if (!selected.length) return null;

  const prices = new Map<string, PublishedPriceUpdate | null>();
  let fullSnapshot: { source: PublishedPrice['source']; codes: string[] } | undefined;
  for (const file of selected) {
    const source = { name: file.name, version: file.version, date: file.date };
    const xml = await readPublishedXml(await file.download());
    if (file.full && XMLValidator.validate(xml) !== true) throw new Error('The full price file is not valid XML.');
    const updates = parsePublishedPriceUpdates(xml, storeKey, source);
    if (file.full) fullSnapshot = { source, codes: [...updates.keys()] };
    for (const [code, price] of updates) if (price || !prices.has(code)) prices.set(code, price);
  }
  return { version: selected.at(-1)!.version, prices, fullSnapshot };
}
