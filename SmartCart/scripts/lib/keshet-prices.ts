import { gunzipSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { offerIdentity } from '@/lib/catalog/normalize';

const FILE_LIMIT = 32 * 1024 * 1024;
const CHAIN_ID = '7290785400000';
const RETAILER = 'keshet_teamim';
const units: Record<string, string> = { גרם: 'g', קילוגרם: 'kg', מיליליטר: 'ml', ליטר: 'l', יחידות: 'unit' };
const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
const decodeText = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/gu, (_, token: string) => entities[token]!);
const parser = new XMLParser({
  parseTagValue: false,
  processEntities: false,
  isArray: (_, path) => path === 'Root.Items.Item'
});

/** Read the original PriceFull snapshot from the retailer's public transparency portal. */
export function parseKeshetPrices(buffer: Buffer, filename: string): CatalogRecord[] {
  const file = /^PriceFull(7290785400000)-(\d{3})-(\d{3})-(\d{4})(\d{2})(\d{2})-?\d{4,6}\.(?:gz|xml)$/iu.exec(filename);
  if (!file) throw new Error('Choose a Keshet Teamim PriceFull file with its original filename.');
  if (buffer.length > FILE_LIMIT) throw new Error('Keshet Teamim price file is too large.');
  const xmlBytes = buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer, { maxOutputLength: FILE_LIMIT }) : buffer;
  const encoding = xmlBytes[0] === 0xff && xmlBytes[1] === 0xfe ? 'utf-16le' :
    xmlBytes[0] === 0xfe && xmlBytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(xmlBytes);
  if (/<!DOCTYPE/iu.test(xml)) throw new Error('Unexpected document type declaration in the price file.');
  const { Root: source } = parser.parse(xml);
  const rows: Array<Record<string, string>> | undefined = source?.Items?.Item;
  if (source?.ChainID !== CHAIN_ID || Number(source.SubChainID) !== Number(file[2]) ||
      Number(source.StoreID) !== Number(file[3]) || !Array.isArray(rows)) {
    throw new Error('The price file does not match the Keshet Teamim branch in its filename.');
  }

  const snapshotDate = `${file[4]}-${file[5]}-${file[6]}`;
  const records = rows.flatMap((item): CatalogRecord[] => {
    const code = String(item.ItemCode ?? '');
    const listedPriceIls = Number(item.ItemPrice);
    // Published weight bases vary. Only compare packages until weight pricing is verified.
    if (item.bIsWeighted !== '0' || (item.ItemStatus && item.ItemStatus !== '1') ||
        !/^\d{1,18}$/u.test(code) || !item.ItemName?.trim() || !Number.isFinite(listedPriceIls) || listedPriceIls <= 0) return [];
    const unit = units[item.UnitQty ?? ''];
    const quantity = Number(item.Quantity);
    const hasSize = Boolean(unit) && Number.isFinite(quantity) && quantity > 0;
    const name = decodeText(item.ItemName.trim());
    const identity = { retailer: RETAILER, chainId: CHAIN_ID, subChainId: file[2]!, storeId: file[3]!, productCode: code };
    return [{
      ...identity, _id: offerIdentity(identity), name,
      package: { quantity: hasSize ? quantity : 1, unit: hasSize ? unit : 'unit', isWeighted: false },
      pricing: { listedPriceIls: Math.round(listedPriceIls * 100) / 100 },
      ...(typeof item.ManufactureName === 'string' && item.ManufactureName.trim() && {
        manufacturer: { name: decodeText(item.ManufactureName.trim()) }
      }),
      ...(typeof item.PriceUpdateTime === 'string' && { priceUpdatedAt: item.PriceUpdateTime }),
      snapshotDate, source: { priceFile: filename }
    }];
  });
  if (!records.length) throw new Error('No usable package prices were found in the Keshet Teamim file.');
  return records;
}
