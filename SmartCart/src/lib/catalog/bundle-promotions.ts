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

const field = (xml: string, key: string) => xml.match(new RegExp(`<${key}>([^<]*)</${key}>`, 'u'))?.[1]?.trim() ?? '';
const sections = (xml: string, key: string) => [...xml.matchAll(new RegExp(`<${key}>([\\s\\S]*?)</${key}>`, 'gu'))].map(match => match[1]!);
const xmlText = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/gu, (_match, value: 'amp' | 'quot' | 'apos' | 'lt' | 'gt') =>
  ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' })[value]);

function parseGroupedBundlePromotions(files: string[], branchIds: readonly string[], now: Date, shufersal: boolean) {
  const promotionRows = new Map<string, string>();
  for (const xml of files) {
    const header = xml.split('<Promotions>', 1)[0]!;
    const ids = ['ChainID', 'SubChainID', 'StoreID'].map(key => field(header, key));
    if (!ids.every((id, index) => /^\d+$/u.test(id) && normalizedBarcode(id) === normalizedBarcode(branchIds[index] ?? ''))) {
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
        ['PromotionDays', 'PromotionStartHour', 'PromotionEndHour', 'AdditionalRestrictions', 'Remarks']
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
    const limit = redemption ? Number(redemption) : 1;
    const giftItem = field(row, 'IsGiftItem');
    if (!validBundle(quantity, totalIls, limit)) continue;
    if (shufersal) {
      if (!redemption || !['', '0'].includes(giftItem) || (limit > 0 && items.length > 1) ||
          items.some(item => field(item, 'RewardType') !== '10')) continue;
    } else {
      // Carrefour and Keshet can put the pack count in IsGiftItem on fixed-price bundles.
      const discountRate = Number(field(first, 'DiscountRate'));
      if (items.length !== 1 || field(group, 'DiscountType') !== '' || field(first, 'ItemType') !== '1' ||
          !['1', '10'].includes(field(first, 'RewardType')) || !(discountRate > 0 && discountRate < 100) ||
          (!['', '0'].includes(giftItem) && Number(giftItem) !== quantity)) continue;
    }
    if (items.some(item => field(item, 'bIsWeighted') !== '0' || Number(field(item, 'MaxQty')) !== 0 ||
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

/** Index only exact-branch, unrestricted offers for a fixed number of identical packs. */
export function parseShufersalBundlePromotions(files: string[], storeKey: string, now = new Date()) {
  return parseGroupedBundlePromotions(files, storeKey.split(':').slice(1), now, true);
}

/** Carrefour and Keshet both publish a fixed total for packs of one SKU. */
export function parseFixedPriceBundlePromotions(files: string[], branchIds: readonly string[], now = new Date()) {
  return parseGroupedBundlePromotions(files, branchIds, now, false);
}

export function isRecentPromotionFile(date: string) {
  const recent = wallTime.format(new Date(Date.now() - 48 * 60 * 60 * 1_000)).slice(0, 10).replaceAll('-', '');
  return /^\d{8}$/u.test(date) && date >= recent;
}
