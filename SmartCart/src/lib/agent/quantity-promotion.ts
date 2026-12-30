import type { Db } from 'mongodb';
import type { Basket } from '@engine/smartcart-basket-optimizer.mjs';
import { activeBundle } from '@/lib/catalog/bundle-promotions';
import { formatIls } from '@/lib/client/format';
import { mutableFields, saveCart } from '@/lib/db/carts.repository';
import type { Language } from '@/lib/i18n/language';
import type { Cart, PendingClarification, QuantityPromotionQuestion } from '@/lib/shared/types';
import { basketPromotionReport, basketPromotionsMessage, type PromotionLookup, type PromotionReport, type QuantityPromotionOffer } from '@/lib/shopping/basket-promotions';
import { applyCartOperations, type CartOperation } from '@/lib/shopping/cart-ops';
import { shownBaskets } from '@/lib/shopping/optimizer';
import type { CartPipeline } from '@/lib/shopping/pipeline';

export const promotionCopy = {
  he: {
    one: 'לאשר את המבצע ולהגדיל את הכמות?', many: 'אילו מבצעים לאשר? אפשר לסמן אותם או לענות לפי המספרים.',
    hint: 'הכמות תשתנה רק במבצעים שתאשרו.', apply: 'לאשר את המבצע', all: 'לאשר את כל המבצעים',
    select: 'לאשר מבצעים', submit: 'לאשר את המבצעים המסומנים', keep: 'להשאיר את הכמות', kept: 'השארתי את הכמויות בסל כפי שהיו.',
    changed: 'הסל או המבצע השתנו. אפשר לבדוק שוב את מבצעי הכמות.',
    cannotApply: 'לא הצלחתי לאמת את הכמויות החדשות בסל לפי המוצרים והתקציב שנבחרו. הכמויות נשארו כפי שהיו.',
    applied: 'עדכנתי את הכמויות בסל לפי המבצעים שאישרת.', packs: 'אריזות', estimate: 'מחיר משוער לפי המבצע',
    checkout: 'מחיר המבצע הסופי נקבע בקופת החנות.'
  },
  en: {
    one: 'Approve this offer and increase the quantity?', many: 'Which offers should I apply? Select them or reply with their numbers.',
    hint: 'Only the quantities you approve will change.', apply: 'Approve this offer', all: 'Approve all offers',
    select: 'Approve offers', submit: 'Approve selected offers', keep: 'Keep the current quantity', kept: 'I kept the quantities in your cart.',
    changed: 'The cart or offer changed. You can check quantity offers again.',
    cannotApply: 'I couldn’t verify the new quantities with your selected products and budget. I kept the current quantities.',
    applied: 'I updated your cart quantities for the offers you approved.', packs: 'packs', estimate: 'Estimated offer price',
    checkout: 'The retailer confirms the final offer price at checkout.'
  },
  ar: {
    one: 'هل تريد الموافقة على العرض وزيادة الكمية؟', many: 'ما العروض التي تريد تطبيقها؟ اخترها أو أجب بأرقامها.',
    hint: 'ستتغيّر كميات العروض التي توافق عليها فقط.', apply: 'الموافقة على هذا العرض', all: 'الموافقة على جميع العروض',
    select: 'الموافقة على العروض', submit: 'الموافقة على العروض المحدّدة', keep: 'الإبقاء على الكمية الحالية', kept: 'أبقيت الكميات الحالية في سلّتك.',
    changed: 'تغيّرت السلة أو العرض. يمكنك التحقّق من عروض الكمية مجددًا.',
    cannotApply: 'تعذّر تأكيد الكميات الجديدة وفق المنتجات والميزانية المحدّدة. أبقيت الكميات الحالية.',
    applied: 'حدّثت الكميات في سلّتك وفق العروض التي وافقت عليها.', packs: 'عبوات', estimate: 'السعر التقديري للعرض',
    checkout: 'يؤكّد المتجر السعر النهائي للعرض عند الدفع.'
  },
  ru: {
    one: 'Подтвердить акцию и увеличить количество?', many: 'Какие акции применить? Отметьте их или укажите номера.',
    hint: 'Изменится количество только для выбранных акций.', apply: 'Подтвердить эту акцию', all: 'Подтвердить все акции',
    select: 'Подтвердить акции', submit: 'Подтвердить выбранные акции', keep: 'Оставить текущее количество', kept: 'Я сохранил текущее количество в корзине.',
    changed: 'Корзина или акция изменились. Можно проверить акции ещё раз.',
    cannotApply: 'Не удалось подтвердить новое количество для выбранных товаров и бюджета. Количество в корзине сохранено.',
    applied: 'Я изменил количество в корзине для подтверждённых акций.', packs: 'уп.', estimate: 'Расчётная цена по акции',
    checkout: 'Итоговую цену по акции подтверждает магазин при оплате.'
  }
};

export function promotionQuestion(report: PromotionReport, revision: number, language: Language,
  intro = basketPromotionsMessage(report, language)): PendingClarification | null {
  const { offers } = report;
  if (!offers.length) return null;
  const t = promotionCopy[language];
  const single = offers.length === 1;
  const question = [intro, single ? t.one : t.many].filter(Boolean).join('\n\n');
  return {
    question,
    options: [single ? t.apply : t.all, t.keep],
    quantityPromotion: { revision, offerKeys: offers.map(offer => offer.key) },
    ...(!single && { form: {
      language, intro: question, groups: [],
      checklist: { title: t.select, hint: t.hint, items: offers.map((offer, index) => `(${index + 1}) ${offer.name}`),
        have: t.select, buy: t.keep, numberSelections: true },
      submit: t.submit
    } })
  };
}

const clean = (text: string) => text.normalize('NFKC').replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x0660))
  .toLowerCase().trim().replace(/[.!?؟]+$/u, '').replace(/\s+/gu, ' ');
const copies = Object.values(promotionCopy);
const approvalPrefix = /^(?:(?:אני )?(?:לאשר|אשר(?:י|ו)?|תאשר(?:י|ו)?|מאשר(?:ת)?)(?: לי)?(?: רק)?(?: את)?(?: (?:ה)?מבצע(?:ים)?)?|(?:ה)?מבצע(?:ים)?|רק(?: את)?|approve(?: offers?)?|apply(?: offers?)?|الموافقة على العروض|подтвердить акции) +/u;
const indexList = /^\d{1,2}(?:(?:\s*[,،&]\s*|\s+(?:and|и|و)\s+|\s*[וو][-־]?\s*)\d{1,2})*$/u;

export function isPromotionButton(text: string): boolean {
  const input = clean(text);
  return copies.some(t => {
    const selection = `${clean(t.select)} `;
    return [t.apply, t.all, t.keep].some(label => clean(label) === input) ||
      (input.startsWith(selection) && indexList.test(input.slice(selection.length)));
  });
}

/** An array contains the zero-based offers approved. An empty array declines them all. */
export function readPromotionAnswer(text: string, offerCount: number, no: boolean): number[] | 'choose' | null {
  const input = clean(text);
  if (no || copies.some(t => clean(t.keep) === input) ||
      /^(?:לא תודה|בלי המבצע|לא לאשר|אל תאשר(?:ו|י)?(?: את המבצע)?|(?:לא[, ]+)?(?:תשאיר(?:י|ו)?|להשאיר) את הכמויות?|no deal|decline the offer)$/u.test(input)) return [];
  if (copies.some(t => clean(t.all) === input) || /^(?:לאשר הכל|לאשר הכול|אשר(?:י|ו)? הכל|כולם|כולן|כן[, ]+הכל|all|approve all|yes[, ]+all|كلها|все)$/u.test(input)) {
    return Array.from({ length: offerCount }, (_, index) => index);
  }
  if (copies.some(t => clean(t.apply) === input) ||
      /^(?:כן(?:[, ]+(?:בבקשה|תודה))?|(?:אני )?מאשר(?:ת)?(?: את המבצע)?|(?:כן[, ]+)?(?:אשר(?:י|ו)?|תאשר(?:י|ו)?|תפעיל(?:י|ו)?|לאשר)(?: את)?(?: המבצע)?|כן[, ]+את המבצע|yes(?:[, ]+please)?|i approve|go ahead|approve|apply it|نعم|أوافق|да|подтверждаю)$/u.test(input)) {
    return offerCount === 1 ? [0] : 'choose';
  }
  const selection = input.replace(approvalPrefix, '').replace(/^(?:את )?/u, '');
  if (indexList.test(selection)) {
    const numbers = [...new Set(selection.match(/\d+/gu)!.map(Number))];
    return numbers.every(number => number >= 1 && number <= offerCount) ? numbers.map(number => number - 1) : 'choose';
  }
  return selection !== input ? 'choose' : null;
}

/** Compare store, line and product assignments while allowing only the approved pack increases. */
function basketContents(parts: Basket[], itemIds: string[], offers: QuantityPromotionOffer[] = []) {
  const byLine = new Map(offers.map(offer => [offer.itemId, offer]));
  return parts.flatMap(part => part.items.flatMap(line => {
    const itemId = itemIds[line.itemIndex]!;
    const offer = byLine.get(itemId);
    return line.products.map(product => JSON.stringify([part.storeKey, itemId, product.productId,
      product.packageCount + (offer?.productId === product.productId ? offer.additionalPacks : 0),
      product.package.quantity, product.package.unit, product.package.isWeighted,
      // For weighted products the estimated line price encodes the measured amount.
      product.package.isWeighted ? line.purchasedQuantity : null
    ]));
  })).sort();
}

export async function applyQuantityPromotions(input: {
  db: Db;
  cart: Cart;
  pending: QuantityPromotionQuestion;
  selection: number[];
  lookup: PromotionLookup;
  pipeline: CartPipeline;
  group: string;
  signal: AbortSignal;
}): Promise<{ status: 'applied'; cart: Cart; offers: QuantityPromotionOffer[] } | { status: 'changed'; report?: PromotionReport } | { status: 'cannotApply' }> {
  const { db, cart, pending, selection, lookup, pipeline, group, signal } = input;
  if (!selection.length) return { status: 'cannotApply' };
  const calculation = cart.calculation;
  if (cart.revision !== pending.revision || !calculation?.verification.passed) return { status: 'changed' };
  const before = shownBaskets(cart).parts;
  if (!before.length) return { status: 'changed' };

  const report = await basketPromotionReport(db, cart, lookup, signal, true);
  const offersByKey = new Map(report.offers.map(offer => [offer.key, offer]));
  const offers: QuantityPromotionOffer[] = [];
  const operations: CartOperation[] = [];
  for (const index of selection) {
    const offer = offersByKey.get(pending.offerKeys[index]!);
    if (!offer) return { status: 'changed', report };
    const basket = before.find(part => part.storeKey === offer.storeKey);
    const line = basket?.items.find(line => calculation.itemIds[line.itemIndex] === offer.itemId);
    const product = line?.products[0];
    if (!product || line.products.length !== 1 || product.productId !== offer.productId) return { status: 'changed' };
    const amount = product.packageCount + offer.additionalPacks;
    if (!Number.isSafeInteger(amount) || amount > 500) return { status: 'cannotApply' };
    operations.push({
      op: 'replace_catalog_product', itemId: offer.itemId, product: product.productName,
      catalogProductCode: offer.productCode, quantity: { amount, unit: 'pack' }
    });
    offers.push(offer);
  }

  const { cart: next } = applyCartOperations(cart, operations);
  next.calculation = await pipeline.calculate(next);
  if (!next.calculation.verification.passed) return { status: 'cannotApply' };
  // A deal belongs to the store shown when it was offered. If repricing changes the default
  // recommendation, show the approved store instead, provided that its basket still matches.
  if (!cart.selectedStoreKey && before.length === 1 && shownBaskets(next).parts[0]?.storeKey !== before[0]!.storeKey) {
    next.selectedStoreKey = before[0]!.storeKey;
  }
  const after = basketContents(shownBaskets(next).parts, next.calculation.itemIds);
  if (JSON.stringify(after) !== JSON.stringify(basketContents(before, calculation.itemIds, offers))) return { status: 'cannotApply' };
  if (!offers.every(offer => activeBundle(offer.deal))) return { status: 'changed' };
  signal.throwIfAborted();
  const saved = await saveCart(db, cart.sessionId, cart.revision, mutableFields(next), { group });
  return { status: 'applied', cart: saved, offers };
}

export function promotionAppliedMessage(offers: QuantityPromotionOffer[], language: Language): string {
  const t = promotionCopy[language];
  return [t.applied, ...offers.map(offer =>
    `- **${offer.name}** · ${offer.targetCount} ${t.packs} · ${t.estimate} ${formatIls(offer.priceCents / 100, language)}`),
    t.checkout].join('\n');
}
