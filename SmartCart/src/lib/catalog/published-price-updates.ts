import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { normalizedBarcode } from './barcodes';
import { publishedSize } from './published-sizes';
import { assertStoreFile, downloadStoreFiles, listedText, listStoreFiles, recentStoreFiles, type PublishedFile, type PublishedSource } from './store-files';

/** What a price list says about a product besides its price. */
export interface PublishedDetails {
  productCode: string;
  name: string;
  /** The maker's own text, in some lists longer than the name, which they cut at 20 letters. */
  description?: string;
  manufacturer?: { name: string; country?: string };
  package: { quantity: number; unit: string; isWeighted: boolean };
  /** The list gives no size, or one that contradicts itself. */
  doubtfulSize?: true;
}

export interface PublishedPrice {
  priceIls: number;
  weighted: boolean;
  details?: PublishedDetails;
  updatedAt?: string;
  source: PublishedSource;
}

export type PublishedPriceUpdate = PublishedPrice | { inactive: true; source: PublishedSource };

const parser = new XMLParser({ parseTagValue: false, processEntities: false });
/** What the lists write when they do not know the maker. */
const NO_MANUFACTURER = /^(?:[-–—.,\s]*|כללי|לא ידוע|לא מוגדר|unknown|other)$/iu;
// Coupons, deposits, delivery and service fees and donations stand in the lists like products, mostly for ₪0.01.
const NOT_A_PRODUCT = /קופון|^(?:(?:חיוב|אריזת) )?פי?קדון|^משלוח(?:ים)?(?! מנות)(?:\s|$)|^דמי (?:משלוח|מישלוח|ליקוט|ביטול)|^זיכוי|^תרומ[הת]|^עמלת|^החזר מתנה|^בדיקה$|^פריט (?:מבצע|חסום)|^מסירה אישית/u;
/** Nothing real costs less. Cheaper rows are carrier bags, lids, tests and notes for the cashier. */
const LOWEST_PRICE_CENTS = 50;

export function parsePublishedPriceUpdates(xml: string, storeKey: string, source: PublishedSource) {
  if (/<!DOCTYPE/iu.test(xml)) throw new Error('Unexpected document type in the price file.');
  const { Root: root } = parser.parse(xml);
  assertStoreFile([root?.ChainID ?? root?.ChainId, root?.SubChainID ?? root?.SubChainId, root?.StoreID ?? root?.StoreId], storeKey);
  const retailer = storeKey.split(':')[0]!;
  const items = root?.Items?.Item;
  const rows: Array<Record<string, string>> = Array.isArray(items) ? items : items ? [items] : [];
  if (!rows.length || !/<\/Root>\s*$/u.test(xml)) throw new Error('The published price file is incomplete.');

  // Status 0 means the product was cancelled, but Rami Levy now writes it on every product it sells.
  const statusUnused = retailer === 'rami_levy' && rows.every(row => row.ItemStatus === '0');

  const prices = new Map<string, PublishedPriceUpdate | null>();
  for (const row of rows) {
    if (typeof row.ItemCode !== 'string' || !/^\d{1,18}$/u.test(row.ItemCode)) continue;
    const code = normalizedBarcode(row.ItemCode);
    const name = listedText(row.ItemName);
    const cents = Math.round(Number(row.ItemPrice) * 100);
    const weighted = row.bIsWeighted === '1';
    const updatedAt = row.PriceUpdateTime ?? row.PriceUpdateDate;
    const status = statusUnused ? '' : row.ItemStatus ?? '';
    const eligible = Number.isSafeInteger(cents) && cents <= 100_000_000 &&
      ['0', '1'].includes(row.bIsWeighted ?? '') && ['', '1'].includes(status);
    const price: PublishedPriceUpdate | null = status === '0' || cents < LOWEST_PRICE_CENTS || (name && NOT_A_PRODUCT.test(name))
      ? { inactive: true, source }
      : eligible ? {
        priceIls: cents / 100, weighted, source,
        ...(name ? { details: productDetails(retailer, row, name, weighted) } : {}),
        updatedAt: typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt)) ? updatedAt : undefined
      } : null;
    const existing = prices.get(code);
    if (existing === undefined || (existing && price && (
      ('inactive' in existing && 'inactive' in price) ||
      (!('inactive' in existing) && !('inactive' in price) && existing.priceIls === price.priceIls &&
        existing.weighted === price.weighted)))) prices.set(code, price);
    else prices.set(code, null);
  }
  if (!prices.size) throw new Error('The published price file has no product codes.');
  return prices;
}

function productDetails(retailer: string, row: Record<string, string>, name: string, weighted: boolean): PublishedDetails {
  const description = listedText(row.ManufactureItemDescription ?? row.ManufacturerItemDescription);
  const manufacturer = listedText(row.ManufactureName ?? row.ManufacturerName);
  const country = listedText(row.ManufactureCountry);
  // Every list prices produce, meat and cheese sold by weight per kilogram, whatever amount it writes beside it.
  const size = weighted ? null : publishedSize(retailer, row);
  return {
    productCode: row.ItemCode!,
    name: name.slice(0, 200),
    ...(description && description !== name ? { description: description.slice(0, 200) } : {}),
    ...(manufacturer && !NO_MANUFACTURER.test(manufacturer) ? { manufacturer: {
      name: manufacturer.slice(0, 100), ...(country && !NO_MANUFACTURER.test(country) ? { country: country.slice(0, 60) } : {})
    } } : {}),
    package: weighted ? { quantity: 1, unit: 'kg', isWeighted: true }
      : { quantity: size?.quantity ?? 1, unit: size?.unit ?? 'unit', isWeighted: false },
    ...(weighted || (size && !size.doubtful) ? {} : { doubtfulSize: true as const })
  };
}

/** A store's prices since `version`, or its whole list without one. Null when nothing newer is published. */
export async function readPublishedPriceUpdates(storeKey: string, version: string, now = new Date(), listing?: PublishedFile[]) {
  const files = recentStoreFiles(listing ?? await listStoreFiles(storeKey, now), storeKey, 'price', now);
  const full = files.findLast(file => file.full);
  if (!full && !version) throw new Error('No recent full price list for this branch.');
  // A store that stops publishing would otherwise keep its old prices and nobody would know.
  if (!files.length) throw new Error('No recent price file for this branch.');
  const minimum = full?.version ?? version;
  const selected = files.filter(file => (file === full || !file.full) && file.version >= minimum && file.version > version);
  if (!selected.length) return null;

  const prices = new Map<string, PublishedPriceUpdate | null>();
  let fullSnapshot: { source: PublishedSource; codes: string[] } | undefined;
  for await (const { file, xml } of downloadStoreFiles(selected)) {
    const source = { name: file.name, version: file.version, date: file.date };
    if (file.full && XMLValidator.validate(xml) !== true) throw new Error('The full price file is not valid XML.');
    const updates = parsePublishedPriceUpdates(xml, storeKey, source);
    if (file.full) fullSnapshot = { source, codes: [...updates.keys()] };
    for (const [code, price] of updates) if (price || !prices.has(code)) prices.set(code, price);
  }
  return { version: selected.at(-1)!.version, prices, fullSnapshot };
}
