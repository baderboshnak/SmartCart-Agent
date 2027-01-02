import type { PackDeal } from '@engine/engine-types.mjs';

/** A sale open to every customer, as one product gets it: a lower price per pack (quantity 1) or several packs for one price. */
export interface StoreDeal extends PackDeal {
  startsAt?: string;
}

const wallTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

/** The clock in Israel, written as the stores write their sale times: 2027-01-02T18:05:00. */
export const israelTime = (now: Date) => wallTime.format(now).replace(' ', 'T');

/** A store's sale time in the same form, or null for anything else. */
export function saleTime(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/u.test(value) ? value.slice(0, 19).replace(' ', 'T') : null;
}

export function isRunningDeal({ startsAt, endsAt }: Pick<StoreDeal, 'startsAt' | 'endsAt'>, now = new Date()): boolean {
  const current = israelTime(now);
  return (!startsAt || saleTime(startsAt)! <= current) && (!endsAt || current <= saleTime(endsAt)!);
}

/** The lowest price that a sale sets for a single pack, if that is under the regular one. */
export function singlePackDeal<T extends PackDeal>(deals: readonly T[], regularIls: number): T | undefined {
  return deals.filter(deal => deal.quantity === 1 && Math.round(deal.totalIls * 100) < Math.round(regularIls * 100))
    .sort((a, b) => a.totalIls - b.totalIls)[0];
}

export function isValidDeal({ quantity, totalIls, limit }: Pick<StoreDeal, 'quantity' | 'totalIls' | 'limit'>): boolean {
  return Number.isInteger(quantity) && quantity >= 1 && quantity <= 100 &&
    Number.isFinite(totalIls) && totalIls > 0 && Number.isSafeInteger(limit) && limit >= 0;
}

/** The ordinary fixed-price sales that Rami Levy's website shows on a product. */
export function parseRamiLevyDeals(value: unknown, now = new Date()): StoreDeal[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || entry.active !== 1 || entry.type !== 1 || entry.deleted_at ||
        entry.is_wallet !== 0 || entry.is_club !== 0 || entry.is_personal !== 0 || entry.is_whole_cart !== 0 ||
        entry.k_scm || entry.k_cmt || entry.k_acz_dis || entry.max_in_doc == null) return [];
    const startsAt = saleTime(entry.from), endsAt = saleTime(entry.to);
    const label = typeof entry.label === 'string' ? entry.label.replace(/\s+/gu, ' ').trim().slice(0, 140) : '';
    const deal: StoreDeal = { quantity: Number(entry.cmt), totalIls: Number(entry.scm), limit: Number(entry.max_in_doc), label };
    return startsAt && endsAt && isValidDeal(deal) && isRunningDeal({ startsAt, endsAt }, now) ? [{ ...deal, endsAt }] : [];
  });
}
