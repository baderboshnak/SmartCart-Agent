import { gunzipSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { offerIdentity } from '@/lib/catalog/normalize';

const FILE_LIMIT = 32 * 1024 * 1024;
const chainIds: Readonly<Record<string, string>> = {
  keshet_teamim: '7290785400000', carrefour: '7290055700007', bitan: '7290055700007',
  quik: '7290055700007', victory: '7290696200003', tiv_taam: '7290873255550',
  mahsanei_hashuk: '7290661400001', shuk_hayir: '7290058148776', super_sapir: '7290058156016',
  super_yuda: '7290058177776', politzer: '7291059100008', het_cohen: '7290455000004', fresh_market: '7290876100000'
};
// The Carrefour Group portal names the files by the public store number and
// declares a separate internal StoreID for each online storefront in the XML.
const carrefourOnlineStores: Readonly<Record<string, readonly [string, string]>> = {
  carrefour: ['471', '530'], bitan: ['472', '903'], quik: ['473', '520']
};
const units: Record<string, string> = {
  גרם: 'g', קילוגרם: 'kg', מיליליטר: 'ml', ליטר: 'l', ליטרים: 'l', יחידה: 'unit', יחידות: 'unit'
};
const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
const decodeText = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/gu, (_, token: string) => entities[token]!);
const parser = new XMLParser({
  parseTagValue: false,
  processEntities: false,
  isArray: (_, path) => path === 'Root.Items.Item'
});

/** Read an original branch PriceFull file from the retailer's transparency portal. */
export function parsePublishedPrices(buffer: Buffer, filename: string, retailer: string): CatalogRecord[] {
  const file = /^PriceFull(\d{13})-(\d{3})-(\d{3})-(\d{4})(\d{2})(\d{2})-?\d{4,6}\.(?:gz|xml)$/iu.exec(filename);
  if (!file || !Object.hasOwn(chainIds, retailer) || file[1] !== chainIds[retailer]) {
    throw new Error('Choose a supported retailer and its original PriceFull filename.');
  }
  if (buffer.length > FILE_LIMIT) throw new Error('The price file is too large.');
  const xmlBytes = buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer, { maxOutputLength: FILE_LIMIT }) : buffer;
  const encoding = xmlBytes[0] === 0xff && xmlBytes[1] === 0xfe ? 'utf-16le' :
    xmlBytes[0] === 0xfe && xmlBytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(xmlBytes);
  if (/<!DOCTYPE/iu.test(xml)) throw new Error('Unexpected document type declaration in the price file.');
  const { Root: source } = parser.parse(xml);
  const rows: Array<Record<string, string>> | undefined = source?.Items?.Item;
  const onlineStore = Object.hasOwn(carrefourOnlineStores, retailer) ? carrefourOnlineStores[retailer] : undefined;
  const matchesStore = onlineStore
    ? file[3] === onlineStore[0] && Number(source?.StoreID) === Number(onlineStore[1])
    : Number(source?.StoreID) === Number(file[3]);
  const matchesSubChain = Number(source?.SubChainID) === Number(file[2]) ||
    (retailer === 'tiv_taam' && file[2] === '000' && Number(source?.SubChainID) === 1);
  if (source?.ChainID !== file[1] || !matchesSubChain || !matchesStore || !Array.isArray(rows)) {
    throw new Error('The price file does not match the retailer and branch in its filename.');
  }

  const snapshotDate = `${file[4]}-${file[5]}-${file[6]}`;
  const subChainId = String(source.SubChainID).padStart(3, '0');
  const storeId = String(source.StoreID).padStart(3, '0');
  const reportsZeroStatus = retailer === 'shuk_hayir' || retailer === 'super_sapir';
  const recentSaleCutoff = Date.parse(snapshotDate) - 30 * 86_400_000;
  const records = rows.flatMap((item): CatalogRecord[] => {
    const code = String(item.ItemCode ?? '');
    const listedPriceIls = Number(item.ItemPrice);
    // These two Bina feeds mark every row as 0. Retain only recently sold
    // products from those rows and leave stock confirmation to the storefront.
    const recentlySold = Date.parse(item.LastSaleDateTime ?? '') >= recentSaleCutoff;
    const usableStatus = !item.ItemStatus || item.ItemStatus === '1' ||
      (reportsZeroStatus && item.ItemStatus === '0' && recentlySold);
    // Published weight bases vary. Only compare packages until weight pricing is verified.
    if (item.bIsWeighted !== '0' || !usableStatus ||
        !/^\d{1,18}$/u.test(code) || !item.ItemName?.trim() || !Number.isFinite(listedPriceIls) || listedPriceIls <= 0) return [];
    // Victory publishes kilograms even for products whose amounts are in grams
    // or millilitres. Leave their size to the engine's product-name evidence.
    const quantity = Number(item.Quantity);
    const declaredUnit = units[item.UnitQty?.trim() ?? ''];
    const litrePrice = Number(item.UnitOfMeasurePrice);
    const corroboratedLitres = item.UnitOfMeasure?.trim() === 'ליטר' &&
      litrePrice > 0 && Math.abs(litrePrice * quantity - listedPriceIls) <= quantity * 0.005 + 0.01;
    const unit = retailer === 'victory' ? undefined : declaredUnit ?? (corroboratedLitres ? 'l' : undefined);
    const hasSize = Boolean(unit) && Number.isFinite(quantity) && quantity > 0;
    const name = decodeText(item.ItemName.trim());
    const identity = { retailer, chainId: file[1]!, subChainId, storeId, productCode: code };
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
  if (!records.length) throw new Error('No usable package prices were found in the file.');
  return records;
}
