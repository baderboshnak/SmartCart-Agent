import { setImmediate as breathe } from 'node:timers/promises';
import { normalizedBarcode } from './barcodes';
import { isRunningDeal, isValidDeal, saleTime, type StoreDeal } from './store-deals';
import { assertStoreFile, downloadStoreFiles, listedText, recentStoreFiles, type PublishedFile } from './store-files';

// The sale lists of all chains have one form, compared on 2027-01-02. Each sale names its products with the
// number of packs (MinQty) and what they cost together (DiscountedPrice). Most conditions have a field, but
// some stand only in the text: "the second at half price", "members", "with a purchase over ₪100".

/** A sale on one product before its regular price is known. */
export interface PublishedDeal extends StoreDeal {
  /** The discount in percent that the list states. */
  discountRate?: number;
  weighted: boolean;
}

/** Sales that start soon are kept too, because the next list may come only after they start. */
const UPCOMING_MS = 2 * 86_400_000;
const CONDITION = /מועדון|השני|שני ב|הזול|ציפר|קופון|אשראי|(?<!מ)עובד|בקני|מעל|לחבר|\d\s*\+\s*1(?!\d)|דיגיטל|אפליקצ|תווית|מתנה/u;
/** 1 and 10: one price for a number of packs. 2 and 3: a lower price by percentage or as an amount. */
const PRICE_REWARDS = new Set(['1', '2', '3', '10']);

const field = (xml: string, key: string) => xml.match(new RegExp(`<${key}>([^<]*)</${key}>`, 'u'))?.[1]?.trim() ?? '';
const isZero = (text: string) => text === '' || Number(text) === 0;

/** False for a sale that runs only a few hours of every day. */
function runsAllDay(row: string): boolean {
  const [from, to] = ['PromotionStartHour', 'PromotionEndHour'].map(key => /^(\d{2}):(\d{2})/u.exec(field(row, key)));
  return !from || !to || Number(to[1]) * 60 + Number(to[2]) - Number(from[1]) * 60 - Number(from[2]) >= 12 * 60;
}

/** How many times one purchase can use the sale; some lists say it only in words ("מוגבל ל2 יח'"). */
function redemptionLimit(row: string, label: string): number {
  const listed = Number(field(row, 'RedemptionLimit'));
  if (Number.isSafeInteger(listed) && listed > 0) return listed;
  if (!label.includes('מוגבל')) return 0;
  return Number(/מוגבל\s*(?:ל\s*-?\s*)?(\d{1,2})(?!\d)/u.exec(label)?.[1]) || 1;
}

function saleDeals(row: string, now: Date): Array<[string, PublishedDeal]> {
  const label = listedText(field(row, 'PromotionDescription')) ?? '';
  const startsAt = saleTime(field(row, 'PromotionStartDateTime'));
  const end = saleTime(field(row, 'PromotionEndDateTime'));
  // A sale "until 2 January 00:00" still runs on 2 January.
  const endsAt = end?.replace(/T00:00:00$/u, 'T23:59:59');
  if (!startsAt || !endsAt || !isRunningDeal({ endsAt }, now) || !isRunningDeal({ startsAt }, new Date(now.getTime() + UPCOMING_MS))) return [];
  if (!/^0(?:\s|$)/u.test(field(row, 'ClubID')) || !isZero(field(row, 'AdditionalIsCoupon')) || !isZero(field(row, 'PromotionDays')) ||
      !isZero(field(row, 'AdditionalMinBasketAmount')) || !runsAllDay(row) || CONDITION.test(`${label} ${field(row, 'Remarks')}`)) return [];
  // Two groups mean "buy these and get those".
  const groups = [...row.matchAll(/<Group>([\s\S]*?)<\/Group>/gu)];
  if (groups.length !== 1 || !isZero(field(groups[0]![1]!, 'MinPurchaseAmount'))) return [];
  const limit = redemptionLimit(row, label);
  return [...groups[0]![1]!.matchAll(/<PromotionItem>([\s\S]*?)<\/PromotionItem>/gu)].flatMap(match => {
    const item = match[1]!;
    const code = field(item, 'ItemCode');
    const weighted = field(item, 'bIsWeighted') === '1';
    const minimum = Number(field(item, 'MinQty') || 0), most = Number(field(item, 'MaxQty') || 0);
    const totalIls = Number(field(item, 'DiscountedPrice') || 0);
    // By weight, a list asks for 10 grams or one kilogram and means every kilogram; "from two kilograms" is left out.
    const quantity = weighted ? (minimum <= 0.05 || minimum === 1 ? 1 : 0) : minimum || 1;
    const deal = {
      quantity, totalIls, label: label.slice(0, 100), startsAt, endsAt,
      limit: weighted ? 0 : limit || (most >= quantity ? Math.floor(most / quantity) : 0)
    };
    if (!/^\d{1,18}$/u.test(code) || !PRICE_REWARDS.has(field(item, 'RewardType')) || !isValidDeal(deal)) return [];
    const discountRate = Number(field(item, 'DiscountRate'));
    return [[normalizedBarcode(code), { ...deal, weighted, ...(discountRate > 0 ? { discountRate } : {}) }]];
  });
}

/** Sales for every customer by product code, without leading zeros. Later files replace the sales they repeat. */
export async function parsePublishedSales(files: AsyncIterable<string> | Iterable<string>, storeKey: string, now = new Date()): Promise<Map<string, PublishedDeal[]>> {
  const sales = new Map<string, Array<[string, PublishedDeal]>>();
  let read = 0;
  for await (const xml of files) {
    const head = xml.slice(0, 2_000);
    assertStoreFile(['ChainI[Dd]', 'SubChainI[Dd]', 'StoreI[Dd]'].map(key => field(head, key)), storeKey);
    for (const match of xml.matchAll(/<Promotion>([\s\S]*?)<\/Promotion>/gu)) {
      sales.set(field(match[1]!, 'PromotionID') || `sale-${read}`, saleDeals(match[1]!, now));
      // A long list would otherwise hold up every customer of this server.
      if (++read % 100 === 0) await breathe();
    }
  }
  const byCode = new Map<string, PublishedDeal[]>();
  for (const deals of sales.values()) for (const [code, deal] of deals) byCode.set(code, [...(byCode.get(code) ?? []), deal]);
  return byCode;
}

const MAX_DEALS = 4;

/** The sales worth keeping for a product that regularly costs this much, or none when they cannot be true. */
export function dealsForProduct(deals: readonly PublishedDeal[], regularIls: number, isWeighted: boolean): StoreDeal[] {
  const kept = new Map<string, StoreDeal>();
  for (const { discountRate, weighted, ...deal } of [...deals].sort((a, b) => a.totalIls / a.quantity - b.totalIls / b.quantity || a.limit - b.limit)) {
    const share = deal.totalIls / (deal.quantity * regularIls);
    if (weighted !== isWeighted || share >= 0.999 || share < 0.1) continue;
    // Less than 40% of the regular price must also stand in the text, or agree with the stated discount.
    const stated = (deal.label.match(/\d+(?:\.\d+)?/gu) ?? []).some(number => Number(number) === deal.totalIls) ||
      (discountRate !== undefined && Math.abs(discountRate - (1 - share) * 100) <= 2);
    if (share < 0.4 && !stated) continue;
    const key = `${deal.quantity}:${deal.totalIls}`;
    if (!kept.has(key) && kept.size < MAX_DEALS) kept.set(key, deal);
  }
  const sorted = [...kept.values()].sort((a, b) => a.quantity - b.quantity || a.totalIls - b.totalIls);
  // "3 for ₪99.90" beside "2 for ₪129.90" was meant for another product.
  return sorted.filter(deal => !sorted.some(other => other.quantity < deal.quantity && other.totalIls > deal.totalIls));
}

/** The store's sales from its newest full list and every change since, or null when nothing is newer than `version`. */
export async function readPublishedSales(storeKey: string, version: string, listing: PublishedFile[], now = new Date()):
  Promise<{ version: string; deals: Map<string, PublishedDeal[]> } | null> {
  const files = recentStoreFiles(listing, storeKey, 'promo', now);
  const full = files.findLast(file => file.full);
  const newest = files.at(-1);
  if (!full || !newest || newest.version <= version) return null;
  const downloads = downloadStoreFiles(files.filter(file => file === full || (!file.full && file.version >= full.version)));
  return { version: newest.version, deals: await parsePublishedSales((async function* () { for await (const { xml } of downloads) yield xml; })(), storeKey, now) };
}
