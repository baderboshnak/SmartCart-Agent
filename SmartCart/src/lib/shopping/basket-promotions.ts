import type { PackDeal } from '@engine/engine-types.mjs';
import type { Basket } from '@engine/smartcart-basket-optimizer.mjs';
import { packsPrice, type UnitPricing } from '@engine/smartcart-pack-price.mjs';
import type { Db } from 'mongodb';
import { storeDisplayName } from '@/lib/catalog/normalize';
import { isRunningDeal } from '@/lib/catalog/store-deals';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { saveWebsitePrices } from '@/lib/catalog/website-prices';
import { formatIls } from '@/lib/client/format';
import { findProductsByIds } from '@/lib/db/products.repository';
import { localizedStore } from '@/lib/i18n/display';
import type { Language } from '@/lib/i18n/language';
import { messages } from '@/lib/i18n/messages';
import { assertUserQuote } from './request-items';
import { shownBaskets } from './optimizer';
import type { Cart, CartItem } from '@/lib/shared/types';
import { ValidationError } from '@/lib/shared/errors';

export interface PublishedBundles {
  store: string;
  basis: 'catalog' | 'website';
  products: Map<string, { pricing: UnitPricing; deals: PackDeal[] }>;
}

export type PromotionLookup = (db: Db, basket: Basket, signal: AbortSignal, fresh?: boolean) => Promise<PublishedBundles | null>;
const cents = (value: number) => Math.round(value * 100);

/** The running deals for several packs of a basket's products, with today's prices. */
export const lookupBasketPromotions: PromotionLookup = async (db, basket, signal, fresh) => {
  signal.throwIfAborted();
  const ids = [...new Set(basket.items.flatMap(line => line.products)
    .filter(product => !product.package.isWeighted).map(product => product.productId))];
  // Rami Levy publishes its sales only on its website.
  const online = basket.retailer === 'rami_levy';
  if (online) {
    const offers = await supplierProducts(db, ids, { fresh, signal });
    if (!Object.values(offers).some(({ offer }) => offer?.deals)) return null;
    await saveWebsitePrices(db, offers);
  }
  signal.throwIfAborted();
  const products = new Map([...(await findProductsByIds(db, ids)).values()].flatMap(({ _id, pricing, deals }) =>
    deals ? [[_id, { pricing, deals }] as const] : []));
  return { store: storeDisplayName(basket.retailer, basket.storeId), basis: online ? 'website' : 'catalog', products };
};

function quote(count: number, pricing: UnitPricing, deals: PackDeal[]) {
  const { cents: total, regularCents: regular, deal } = packsPrice(pricing, deals, count);
  return { total, regular, count, deal: deal ?? undefined };
}

export function compareBundles(name: string, count: number, pricing: UnitPricing, deals: PackDeal[], upsell = true) {
  const exact = quote(count, pricing, deals);
  const targets = [...new Set(deals.flatMap(deal => {
    if (!Number.isSafeInteger(deal.quantity) || deal.quantity < 2) return [];
    const nextBundle = Math.floor(count / deal.quantity) + 1;
    return !deal.limit || nextBundle <= deal.limit ? [nextBundle * deal.quantity] : [];
  }))].sort((a, b) => a - b);
  const option = upsell ? targets.map(target => quote(target, pricing, deals)).find(candidate =>
    candidate.deal && candidate.total * count < exact.total * candidate.count) : undefined;
  return { name, exact, option };
}

type Comparison = ReturnType<typeof compareBundles>;

export interface QuantityPromotionOffer {
  key: string;
  storeKey: string;
  itemId: string;
  productId: string;
  productCode: string;
  name: string;
  additionalPacks: number;
  targetCount: number;
  priceCents: number;
  deal: PackDeal;
  /** What the offered packs save against buying them at the basket's price per pack. */
  savingCents: number;
}

type ReportComparison = Comparison & { offer?: QuantityPromotionOffer };

export async function basketPromotionReport(db: Db, cart: Cart, lookup: PromotionLookup, signal: AbortSignal, fresh = false) {
  const itemIds = cart.calculation?.itemIds ?? [];
  const cartItems = new Map(cart.items.map(item => [item.id, item]));
  const { parts } = shownBaskets(cart);
  const reports = await Promise.all(parts.map(async basket => {
    const source = await lookup(db, basket, signal, fresh);
    if (!source) return null;
    const counts = new Map<string, { name: string; count: number; fixedQuantity: boolean; target?: { item: CartItem; code: string } }>();
    for (const line of basket.items) for (const product of line.products) {
      if (product.package.isWeighted) continue;
      const entry = counts.get(product.productId) ?? { name: product.productName, count: 0, fixedQuantity: false };
      entry.count += product.packageCount;
      entry.fixedQuantity ||= line.requestedQuantity.maxAmount !== undefined;
      const item = cartItems.get(itemIds[line.itemIndex]!);
      // More packs can be added to an existing line that only buys this product.
      // A mixed-package line would require changing other products as well.
      if (!entry.target && item && product.productCode && line.products.length === 1) entry.target = { item, code: product.productCode };
      counts.set(product.productId, entry);
    }
    const comparisons = [...counts].flatMap<ReportComparison>(([productId, entry]) => {
      const product = source.products.get(productId);
      if (!product) return [];
      const { target } = entry;
      const comparison = compareBundles(entry.name, entry.count, product.pricing,
        product.deals.filter(deal => isRunningDeal(deal)), Boolean(target) && !entry.fixedQuantity);
      const { option, exact } = comparison;
      if (target && option?.deal) {
        const deal = option.deal;
        const key = JSON.stringify([basket.storeKey, source.store, source.basis, productId, target.item.id,
          exact.count, exact.total, option.count, option.total, option.regular, deal.quantity, cents(deal.totalIls), deal.limit, deal.endsAt]);
        return [{ ...comparison, offer: { key, storeKey: basket.storeKey, itemId: target.item.id, productId, productCode: target.code,
          name: entry.name, additionalPacks: option.count - exact.count, targetCount: option.count, priceCents: option.total, deal,
          savingCents: Math.round(exact.total * option.count / exact.count) - option.total } }];
      }
      return exact.deal ? [comparison] : [];
    });
    return { store: source.store, basis: source.basis, comparisons };
  }));
  const offers = reports.flatMap(part => part?.comparisons.flatMap(comparison => comparison.offer ?? []) ?? []);
  return { reports, offers, priced: parts.length > 0 };
}

export type PromotionReport = Awaited<ReturnType<typeof basketPromotionReport>>;

/** Offers shown without being asked for. Many stores have deals on one product in seven. */
const UNASKED_OFFERS = 3;

/** The best offers that the customer has not seen yet for the same quantities and prices. */
export function newOffers(report: PromotionReport, seen: readonly string[]): PromotionReport {
  const best = new Set(report.offers.filter(offer => !seen.includes(offer.key))
    .sort((a, b) => b.savingCents - a.savingCents).slice(0, UNASKED_OFFERS).map(offer => offer.key));
  const shown = (offer?: QuantityPromotionOffer) => offer !== undefined && best.has(offer.key);
  return {
    ...report,
    reports: report.reports.map(part => part && { ...part, comparisons: part.comparisons.filter(comparison => shown(comparison.offer)) }),
    offers: report.offers.filter(shown)
  };
}

const copy = {
  he: {
    title: 'השוואת מבצעי כמות', forCount: 'בכמות שביקשת', alternative: 'אפשרות בכמות גדולה יותר',
    perPack: 'לאריזה', pack: 'אריזה', packs: 'אריזות', regular: 'מחיר רגיל', extra: 'תוספת לתשלום', lower: 'פחות לתשלום', equal: 'אותו סכום לתשלום',
    catalog: 'המחיר הרגיל לפי מחירון הקטלוג. המבצע לפי פרסום הסניף.', website: 'המחירים והמבצעים לפי אתר החנות.',
    checkout: 'הסכום הסופי תלוי במחיר ובתנאים בקופה.', partial: 'בחלק מהחנויות נתוני המבצעים לא היו זמינים.',
    none: 'לא נמצאו מבצעי כמות מתאימים במקורות שנבדקו.', unavailable: 'לא ניתן היה לבדוק מבצעים לחנויות בסל הזה כעת.',
    unpriced: 'כדי לבדוק מבצעים צריך סל מתומחר עם מוצרים מזוהים.', example: 'לפי המחירים שנתת'
  },
  en: {
    title: 'Quantity offers', forCount: 'At your requested quantity', alternative: 'Option with more packs',
    perPack: 'per pack', pack: 'pack', packs: 'packs', regular: 'Regular price', extra: 'More to pay', lower: 'Less to pay', equal: 'Same total',
    catalog: 'Regular price from the catalog. Offer from the store’s published feed.', website: 'Prices and offers from the store’s website.',
    checkout: 'The final amount depends on checkout prices and terms.', partial: 'Offers were unavailable for some stores.',
    none: 'I found no relevant quantity offers in the sources checked.', unavailable: 'I could not check the offers for these stores right now.',
    unpriced: 'I need a priced basket with identified products to check offers.', example: 'Using the prices you gave'
  },
  ar: {
    title: 'عروض الكمية', forCount: 'بالكمية المطلوبة', alternative: 'خيار بعبوات أكثر',
    perPack: 'للعبوة', pack: 'عبوة', packs: 'عبوات', regular: 'السعر العادي', extra: 'زيادة في المبلغ', lower: 'انخفاض في المبلغ', equal: 'المبلغ نفسه',
    catalog: 'السعر العادي من الكتالوج والعرض من منشور الفرع.', website: 'الأسعار والعروض من موقع المتجر.',
    checkout: 'يتحدد المبلغ النهائي وفق أسعار وشروط الدفع.', partial: 'لم تتوفر بيانات العروض لبعض المتاجر.',
    none: 'لم أجد عروض كمية مناسبة في المصادر التي فُحصت.', unavailable: 'تعذّر التحقق من عروض هذه المتاجر الآن.',
    unpriced: 'أحتاج إلى سلّة مسعّرة بمنتجات محددة للتحقق من العروض.', example: 'حسب الأسعار التي ذكرتها'
  },
  ru: {
    title: 'Акции за количество', forCount: 'При запрошенном количестве', alternative: 'Вариант с большим количеством',
    perPack: 'за упаковку', pack: 'уп.', packs: 'уп.', regular: 'Обычная цена', extra: 'Доплата', lower: 'Меньше к оплате', equal: 'Та же сумма',
    catalog: 'Обычная цена из каталога. Акция из публикации магазина.', website: 'Цены и акции с сайта магазина.',
    checkout: 'Итог зависит от цен и условий на кассе.', partial: 'Данные об акциях части магазинов недоступны.',
    none: 'В проверенных источниках подходящих акций за количество не найдено.', unavailable: 'Сейчас не удалось проверить акции этих магазинов.',
    unpriced: 'Для проверки нужна рассчитанная корзина с определёнными товарами.', example: 'По указанным вами ценам'
  }
};

function renderComparison({ name, exact, option }: Comparison, language: Language, number?: number) {
  const t = copy[language];
  const money = (amount: number) => formatIls(amount / 100, language);
  const line = (title: string, value: Comparison['exact']) =>
    `${title} · ${value.count} ${value.count === 1 ? t.pack : t.packs} · **${money(value.total)}** (${money(value.total / value.count)} ${t.perPack})`;
  const additional = option ? option.total - exact.total : 0;
  return [
    `**${number ? `(${number}) ` : ''}${name}**`,
    line(t.forCount, exact) + (exact.deal ? ` · ${t.regular} ${money(exact.regular)}` : ''),
    ...(option ? [line(t.alternative, option) + ` · ${t.regular} ${money(option.regular)} · ${additional === 0 ? t.equal : `${additional > 0 ? t.extra : t.lower} ${money(Math.abs(additional))}`}`] : [])
  ].join('\n');
}

export function basketPromotionsMessage(report: PromotionReport, language: Language, automatic = false) {
  const t = copy[language];
  const available = report.reports.filter(part => part !== null);
  const relevant = available.filter(part => part.comparisons.length);
  if (!relevant.length) return automatic ? '' : !report.priced ? t.unpriced : !available.length ? t.unavailable
    : available.length < report.reports.length ? `${t.none} ${t.partial}` : t.none;
  const numbers = new Map(report.offers.map((offer, index) => [offer.key, index + 1]));
  return [
    `**${t.title}**`,
    ...relevant.map(part => [
      localizedStore(messages[language], part.store),
      ...part.comparisons.map(comparison => renderComparison(comparison, language,
        report.offers.length > 1 && comparison.offer ? numbers.get(comparison.offer.key) : undefined)),
      t[part.basis]
    ].join('\n\n')),
    available.length < report.reports.length ? t.partial : '',
    t.checkout
  ].filter(Boolean).join('\n\n');
}

export function examplePromotionMessage(input: { product: string; count: number; unitPriceIls: number; bundleCount: number; bundleIls: number; evidence: string },
  source: string, language: Language) {
  const evidence = assertUserQuote(source, input.evidence, 'Comparing the stated promotion');
  const values = new Set([...evidence.matchAll(/\d+(?:[.,]\d+)?/gu)].map(match => Number(match[0].replace(',', '.'))));
  if ([input.count, input.unitPriceIls, input.bundleCount, input.bundleIls].some(value => !values.has(value))) {
    throw new ValidationError('Use the quantities and prices that the customer gave verbatim.');
  }
  const comparison = compareBundles(input.product, input.count, { listedPriceIls: input.unitPriceIls },
    [{ quantity: input.bundleCount, totalIls: input.bundleIls, limit: 1, label: '' }]);
  const t = copy[language];
  return `**${t.example}**\n\n${renderComparison(comparison, language)}${!comparison.option && !comparison.exact.deal ? `\n\n${t.none}` : ''}`;
}
