import type { z } from 'zod';
import { formatIls } from '@/lib/client/format';
import type { Language } from '@/lib/i18n/language';
import { ValidationError } from '@/lib/shared/errors';
import type { ReceiptDocumentSchema, ReceiptReview } from '@/lib/shared/receipt';
import { assertUserQuote } from './request-items';

type Document = z.infer<typeof ReceiptDocumentSchema>;
const cents = (value: number) => Math.round(value * 100);
const nameKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, ' ').trim();
export const RECEIPT_REQUEST = /(?<!\p{L})(?:receipts?|invoice|order confirmation|קבל[הת]|בקבל[הת]|הקבל[הת]|חשבונית|החשבונית|אישור הזמנה|إيصال|الإيصال|فاتورة|الفاتورة|чек\p{L}*|квитанц\p{L}*)(?!\p{L})/iu;

export function receiptDocument(input: Document, request: string, hasPhoto: boolean): NonNullable<ReceiptReview['order']> {
  const { sourceText, ...document } = input;
  if (sourceText) {
    assertUserQuote(request, sourceText, 'Receipt evidence');
    const digits = sourceText.replace(/[٠-٩]/gu, digit => String(digit.charCodeAt(0) - 0x660));
    const numbers = new Set([...digits.matchAll(/\d+(?:[.,]\d+)?/gu)].map(match => Number(match[0].replace(',', '.'))));
    for (const line of document.lines) {
      if ([line.netTotalIls, line.unitPriceIls, line.discountIls, line.promotion?.quantity, line.promotion?.totalIls]
        .some(value => value !== undefined && !numbers.has(value))) {
        throw new ValidationError('Copy prices, discounts and offer terms as shown in the evidence. Do not calculate or guess them while extracting.');
      }
    }
  } else if (!hasPhoto) {
    throw new ValidationError('Quote the typed receipt or order lines verbatim, or attach a clear photo.');
  }
  return document;
}

function charge(line: Document['lines'][number], order: boolean): number | null {
  if (line.netTotalIls !== undefined) return cents(line.netTotalIls);
  if (order && line.promotion && line.quantity === line.promotion.quantity && (line.unit ?? 'units') === 'units') {
    return cents(line.promotion.totalIls);
  }
  if (line.unitPriceIls === undefined || (order && line.promotion)) return null;
  const value = cents(line.unitPriceIls * line.quantity) - cents(line.discountIls ?? 0);
  return value >= 0 ? value : null;
}

function totals(document: NonNullable<ReceiptReview['order']>, isOrder: boolean) {
  const groups = new Map<string, { name: string; barcode?: string; unit: string; quantity: number; amount: number | null; promotion?: string; unitPriceIls?: number }>();
  for (const line of document.lines) {
    const unit = line.unit === 'kg' ? 'g' : line.unit ?? 'units';
    const key = JSON.stringify([line.barcode?.replace(/^0+(?=\d)/u, '') ?? nameKey(line.name), unit]);
    const amount = charge(line, isOrder);
    const quantity = line.quantity * (line.unit === 'kg' ? 1000 : 1);
    const previous = groups.get(key);
    groups.set(key, {
      ...line, unit, quantity: (previous?.quantity ?? 0) + quantity,
      amount: amount === null || previous?.amount === null ? null : (previous?.amount ?? 0) + amount,
      promotion: previous?.promotion ?? line.promotion?.label,
      unitPriceIls: previous && previous.unitPriceIls !== line.unitPriceIls ? undefined : line.unitPriceIls
    });
  }
  return [...groups.values()];
}

export function compareReceipt(order: NonNullable<ReceiptReview['order']>, receipt: NonNullable<ReceiptReview['receipt']>) {
  if ((order.orderNumber && receipt.orderNumber && order.orderNumber !== receipt.orderNumber) ||
      (order.retailer && receipt.retailer && order.retailer !== receipt.retailer)) return null;
  const expected = totals(order, true);
  const actual = totals(receipt, false);
  const matches = (line: typeof expected[number], other: typeof actual[number]) => line.unit === other.unit &&
    (line.barcode && other.barcode ? line.barcode.replace(/^0+(?=\d)/u, '') === other.barcode.replace(/^0+(?=\d)/u, '') : nameKey(line.name) === nameKey(other.name));
  const compared = expected.flatMap(line => {
    const sameItem = actual.filter(other => matches(line, other));
    const billed = sameItem[0];
    if (sameItem.length !== 1 || !billed || expected.filter(other => matches(other, billed)).length !== 1 ||
        Math.abs(billed.quantity - line.quantity) > 1e-6 || billed.amount === null || line.amount === null) return [];
    return [{ name: line.name, promotion: line.promotion, expected: line.amount, actual: billed.amount,
      difference: billed.amount - line.amount, unitPrice: billed.unit === 'units' ? billed.unitPriceIls : undefined }];
  });
  return { compared, unchecked: Math.max(expected.length, actual.length) - compared.length,
    adjustments: Boolean(order.hasUnallocatedDiscount || receipt.hasUnallocatedDiscount) };
}

const copy = {
  he: {
    both: 'צרפו צילום של הקבלה ואישור ההזמנה שבו מופיעים המבצעים, או הדביקו כאן את השורות הרלוונטיות משניהם.',
    order: 'קיבלתי את פרטי הקבלה. צרפו את אישור ההזמנה או את שורות המבצע שהוצגו בה כדי שאוכל להשוות.',
    receipt: 'קיבלתי את פרטי ההזמנה. צרפו את הקבלה או הדביקו את שורות החיוב בפועל.',
    mismatch: 'המסמכים מציינים הזמנות או חנויות שונות. צרפו את האישור והקבלה של אותה הזמנה.',
    none: 'לא מצאתי שורות עם מוצר, כמות וסכום שאפשר להשוות. שלחו את השורות המקבילות משני המסמכים.',
    header: 'השוואת ההזמנה לקבלה', expected: 'בהזמנה', actual: 'בקבלה', each: 'ליחידה', difference: 'הפרש',
    equal: 'הסכומים התאימו בשורות שאפשר היה להשוות.', unchecked: 'שורות ללא התאמה או עם כמות שונה הושארו מחוץ להשוואה.',
    adjustments: 'יש במסמכים הנחה או התאמה שלא שויכה למוצר. ההפרשים בשורות אינם בהכרח ההפרש בסכום הסופי.'
  },
  en: {
    both: 'Attach a photo of the receipt and the order confirmation showing the offers, or paste the relevant lines from both.',
    order: 'I have the receipt details. Attach the order confirmation or paste the offers shown when you ordered.',
    receipt: 'I have the order details. Attach the receipt or paste the lines you were charged.',
    mismatch: 'The documents refer to different orders or retailers. Send the confirmation and receipt for the same order.',
    none: 'I found no matching product, quantity and price lines to compare. Send the corresponding lines from both documents.',
    header: 'Order and receipt comparison', expected: 'On the order', actual: 'On the receipt', each: 'per unit', difference: 'Difference',
    equal: 'The amounts matched on the comparable lines.', unchecked: 'Unmatched lines and lines with different quantities were skipped.',
    adjustments: 'A discount or adjustment was not assigned to a product. The line differences may differ from the final bill difference.'
  },
  ar: {
    both: 'أرفق صورة الإيصال وتأكيد الطلب الذي يعرض العروض، أو الصق البنود المعنية من المستندين.',
    order: 'وصلت تفاصيل الإيصال. أرفق تأكيد الطلب أو الصق العروض التي ظهرت عند الطلب.',
    receipt: 'وصلت تفاصيل الطلب. أرفق الإيصال أو الصق بنود المبالغ المدفوعة.',
    mismatch: 'المستندان يخصّان طلبين أو متجرين مختلفين. أرسل التأكيد والإيصال للطلب نفسه.',
    none: 'تعذّرت مطابقة المنتج والكمية والسعر. أرسل البنود المتقابلة من المستندين.',
    header: 'مقارنة الطلب بالإيصال', expected: 'في الطلب', actual: 'في الإيصال', each: 'للوحدة', difference: 'الفرق',
    equal: 'تطابقت مبالغ البنود القابلة للمقارنة.', unchecked: 'استبعدت البنود المختلفة في الكمية أو غير المطابقة.',
    adjustments: 'ورد خصم أو تعديل غير منسوب إلى منتج. قد تختلف فروق البنود عن فرق الفاتورة النهائي.'
  },
  ru: {
    both: 'Приложите фото чека и подтверждение заказа с акциями или вставьте нужные строки из обоих документов.',
    order: 'Данные чека получены. Приложите подтверждение заказа или вставьте показанные при заказе акции.',
    receipt: 'Данные заказа получены. Приложите чек или вставьте строки с фактическими начислениями.',
    mismatch: 'Документы относятся к разным заказам или магазинам. Пришлите подтверждение и чек одного заказа.',
    none: 'Строки с совпадающими товаром, количеством и ценой не найдены. Пришлите соответствующие позиции из обоих документов.',
    header: 'Сравнение заказа и чека', expected: 'В заказе', actual: 'В чеке', each: 'за штуку', difference: 'Разница',
    equal: 'Суммы в сравнимых строках совпали.', unchecked: 'Строки без пары или с разным количеством пропущены.',
    adjustments: 'Скидка или корректировка не привязана к товару. Разница по строкам может отличаться от разницы итоговых сумм.'
  }
};

export function reviewReceiptMessage(review: ReceiptReview, language: Language): { question: string } | { answer: string } {
  const t = copy[language];
  if (!review.order || !review.receipt) return { question: review.receipt ? t.order : review.order ? t.receipt : t.both };
  const result = compareReceipt(review.order, review.receipt);
  if (!result) return { question: t.mismatch };
  if (!result.compared.length) return { question: t.none };
  const changed = result.compared.filter(line => line.difference !== 0);
  const money = (amount: number) => formatIls(amount / 100, language);
  const output = changed.map(line =>
    `- **${line.name}**${line.promotion ? ` (${line.promotion})` : ''} · ${t.expected} ${money(line.expected)} · ${t.actual} ${money(line.actual)}${line.unitPrice === undefined ? '' : ` (${formatIls(line.unitPrice, language)} ${t.each})`} · **${t.difference} ${line.difference > 0 ? '+' : '−'}${money(Math.abs(line.difference))}**`);
  return { answer: [`**${t.header}**`, changed.length ? output.join('\n') : t.equal,
    result.unchecked ? t.unchecked : '', result.adjustments ? t.adjustments : ''].filter(Boolean).join('\n\n') };
}
