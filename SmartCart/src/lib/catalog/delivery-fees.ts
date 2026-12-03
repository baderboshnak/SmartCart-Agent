import type { StoreRetailer } from '@/lib/checkout/types';

const SOURCES = {
  shufersal: 'https://www.shufersal.co.il/online/he/regu-online',
  rami_levy: 'https://www.rami-levy.co.il/he/orders-and-deliveries'
} satisfies Record<StoreRetailer, string>;

export interface DeliveryFee {
  amountIls: number | null;
  sourceUrl: string;
}

export function parseDeliveryFee(retailer: StoreRetailer, html: string): number | null {
  const text = html.replace(/<[^>]*>/gu, ' ').replace(/&nbsp;/gu, ' ').replace(/&quot;/gu, '"').replace(/\s+/gu, ' ');
  const rate = retailer === 'shufersal'
    ? /יחויב הלקוח בדמי משלוח בסך\s+(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:₪|ש["׳״]ח)/u
    : /עלות המשלוח\s*[-–:]\s*(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:₪|ש["׳״]ח)/u;
  const match = text.match(rate);
  return match?.[1] ? Number(match[1].replace(',', '.')) : null;
}

export async function deliveryFees(): Promise<Record<StoreRetailer, DeliveryFee>> {
  async function lookup(retailer: StoreRetailer): Promise<DeliveryFee> {
    const sourceUrl = SOURCES[retailer];
    try {
      const response = await fetch(sourceUrl, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(5_000) });
      if (response.ok) return { sourceUrl, amountIls: parseDeliveryFee(retailer, await response.text()) };
    } catch {
      // Each store can fail independently. An unknown fee is displayed as unknown.
    }
    return { sourceUrl, amountIls: null };
  }
  const [shufersal, rami_levy] = await Promise.all([lookup('shufersal'), lookup('rami_levy')]);
  return { shufersal, rami_levy };
}
