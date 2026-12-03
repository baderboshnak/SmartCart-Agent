import { gunzipSync } from 'node:zlib';

export interface BundlePromotion {
  quantity: number;
  totalIls: number;
  limit: number;
  label: string;
  endsAt?: string;
}

const wallTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function isActive(from: unknown, to: unknown, now: Date) {
  const format = (value: unknown) => typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/u.test(value) ? value.slice(0, 19).replace(' ', 'T') : '';
  const current = wallTime.format(now).replace(' ', 'T');
  const start = format(from), end = format(to);
  return Boolean(start && end && start <= current && current <= end);
}

export function activeBundle(deal: BundlePromotion, now = new Date()) {
  return !deal.endsAt || wallTime.format(now).replace(' ', 'T') <= deal.endsAt.slice(0, 19).replace(' ', 'T');
}

const validBundle = (quantity: number, totalIls: number, limit: number) =>
  Number.isInteger(quantity) && quantity >= 2 && quantity <= 100 &&
  Number.isFinite(totalIls) && totalIls > 0 && Number.isSafeInteger(limit) && limit >= 0;
export const normalizedBarcode = (code: string) => code.replace(/^0+(?=\d)/u, '');

/** Rami Levy's published product offers, restricted to ordinary fixed-price bundles. */
export function parseRamiBundlePromotions(value: unknown, now = new Date()): BundlePromotion[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || entry.active !== 1 || entry.type !== 1 || entry.deleted_at ||
        entry.is_wallet !== 0 || entry.is_club !== 0 || entry.is_personal !== 0 || entry.is_whole_cart !== 0 ||
        entry.k_scm || entry.k_cmt || entry.k_acz_dis || !isActive(entry.from, entry.to, now)) return [];
    const quantity = Number(entry.cmt), totalIls = Number(entry.scm), limit = Number(entry.max_in_doc);
    if (entry.max_in_doc == null || !validBundle(quantity, totalIls, limit) || typeof entry.label !== 'string') return [];
    return [{ quantity, totalIls, limit, label: entry.label.replace(/\s+/gu, ' ').trim().slice(0, 140), endsAt: entry.to }];
  });
}

const SHUFERSAL_INDEX = 'https://prices.shufersal.co.il/FileObject/UpdateCategory';
const SHUFERSAL_FILES = 'https://pricesprodpublic.blob.core.windows.net';
const FILE_LIMIT = 32 * 1024 * 1024;

const field = (xml: string, key: string) => xml.match(new RegExp(`<${key}>([^<]*)</${key}>`, 'u'))?.[1]?.trim() ?? '';
const sections = (xml: string, key: string) => [...xml.matchAll(new RegExp(`<${key}>([\\s\\S]*?)</${key}>`, 'gu'))].map(match => match[1]!);
const xmlText = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/gu, (_match, value: 'amp' | 'quot' | 'apos' | 'lt' | 'gt') =>
  ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' })[value]);

/** Index only exact-branch, unrestricted offers for a fixed number of identical packs. */
export function parseShufersalBundlePromotions(files: string[], storeKey: string, now = new Date()) {
  const [, chain, subchain, branch] = storeKey.split(':');
  const promotionRows = new Map<string, string>();
  for (const xml of files) {
    const header = xml.split('<Promotions>', 1)[0]!;
    if (![chain, subchain, branch].every((part, index) => part &&
      Number(part) === Number(field(header, ['ChainID', 'SubChainID', 'StoreID'][index]!)))) {
      throw new Error('Promotion feed belongs to another store.');
    }
    for (const row of sections(xml, 'Promotion')) {
      const id = field(row, 'PromotionID');
      if (id) promotionRows.set(id, row);
    }
  }
  const promotions = new Map<string, BundlePromotion[]>();
  for (const row of promotionRows.values()) {
    if (!/^0(?:\s|$)/u.test(field(row, 'ClubID')) || field(row, 'AdditionalIsCoupon') !== '0' ||
        ['PromotionDays', 'PromotionStartHour', 'PromotionEndHour', 'AdditionalRestrictions', 'Remarks', 'IsGiftItem']
          .some(key => !['', '0'].includes(field(row, key))) ||
        !isActive(field(row, 'PromotionStartDateTime'), field(row, 'PromotionEndDateTime'), now)) continue;
    const groups = sections(row, 'Group');
    const group = groups[0];
    if (!group || groups.length !== 1 || Number(field(group, 'MinPurchaseAmount')) !== 0) continue;
    const items = sections(group, 'PromotionItem');
    const first = items[0];
    if (!first) continue;
    const quantity = Number(field(first, 'MinQty')), totalIls = Number(field(first, 'DiscountedPrice'));
    const redemption = field(row, 'RedemptionLimit');
    const limit = Number(redemption);
    if (!redemption || (limit > 0 && items.length > 1) || !validBundle(quantity, totalIls, limit) || items.some(item => field(item, 'RewardType') !== '10' ||
      field(item, 'bIsWeighted') !== '0' || Number(field(item, 'MaxQty')) !== 0 ||
      Number(field(item, 'MinQty')) !== quantity || Number(field(item, 'DiscountedPrice')) !== totalIls)) continue;
    const label = xmlText(field(row, 'PromotionDescription')).replace(/\s+/gu, ' ').slice(0, 140);
    for (const item of items) {
      const code = normalizedBarcode(field(item, 'ItemCode'));
      if (!/^\d{4,18}$/u.test(code)) continue;
      const prior = promotions.get(code) ?? [];
      prior.push({ quantity, totalIls, limit, label, endsAt: field(row, 'PromotionEndDateTime') });
      promotions.set(code, prior);
    }
  }
  return promotions;
}

async function newestFile(storeKey: string, delta: boolean): Promise<string | null> {
  const [, chain, subchain, branch] = storeKey.split(':');
  const query = new URLSearchParams({ catID: delta ? '3' : '4', storeId: String(Number(branch)) });
  const response = await fetch(`${SHUFERSAL_INDEX}?${query}`, { signal: AbortSignal.timeout(4500), redirect: 'error' });
  if (!response.ok) throw new Error('The store promotion index is unavailable.');
  const html = await response.text();
  const prefix = `/promo${delta ? '' : 'full'}/Promo${delta ? '' : 'Full'}${chain}-${subchain?.padStart(3, '0')}-${branch?.padStart(3, '0')}-`;
  const candidates = [...html.matchAll(/href="([^"]*pricesprodpublic\.blob\.core\.windows\.net[^"]+)"/giu)].flatMap(match => {
    const url = new URL(xmlText(match[1]!));
    if (url.origin !== SHUFERSAL_FILES || !url.pathname.startsWith(prefix) || !/^\d{8}-\d{6}\.gz$/u.test(url.pathname.slice(prefix.length))) return [];
    return [url];
  }).sort((a, b) => b.pathname.localeCompare(a.pathname));
  const url = candidates[0];
  if (!url) return null;
  const fileDate = url.pathname.slice(prefix.length, prefix.length + 8);
  const recent = wallTime.format(new Date(Date.now() - 48 * 60 * 60 * 1_000)).slice(0, 10).replaceAll('-', '');
  return fileDate >= recent ? url.href : null;
}

async function readFeed(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(4500), redirect: 'error' });
  if (!response.ok || Number(response.headers.get('content-length')) > FILE_LIMIT || !response.body) {
    throw new Error('The store promotion feed is unavailable.');
  }
  let size = 0;
  const blocks: Uint8Array[] = [];
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > FILE_LIMIT) throw new Error('The store promotion feed is too large.');
    blocks.push(chunk);
  }
  const buffer = Buffer.concat(blocks);
  return (buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer, { maxOutputLength: FILE_LIMIT }) : buffer).toString();
}

const validStore = /^shufersal:\d{4,18}:\d{1,6}:\d{1,6}$/u;
const cache = new Map<string, { expires: number; ready: Promise<Map<string, BundlePromotion[]> | null> }>();

export function shufersalBundlePromotions(storeKey: string): Promise<Map<string, BundlePromotion[]> | null> {
  if (!validStore.test(storeKey)) return Promise.resolve(null);
  const cached = cache.get(storeKey);
  if (cached && cached.expires > Date.now()) return cached.ready;
  const ready = (async () => {
    const [full, delta] = await Promise.all([newestFile(storeKey, false), newestFile(storeKey, true)]);
    if (!full) return null;
    const applicableDelta = delta && new URL(delta).pathname.slice(-18) >= new URL(full).pathname.slice(-18) ? delta : null;
    const files = await Promise.all([full, ...(applicableDelta ? [applicableDelta] : [])].map(readFeed));
    return parseShufersalBundlePromotions(files, storeKey);
  })().catch(() => null);
  if (cache.size >= 12) cache.delete(cache.keys().next().value!);
  cache.set(storeKey, { expires: Date.now() + 3 * 60_000, ready });
  return ready;
}
