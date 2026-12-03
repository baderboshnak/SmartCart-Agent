import type { BasketProductLine } from '@engine/smartcart-basket-optimizer.mjs';
import { formatIls } from '@/lib/client/format';
import { storeDisplayName } from '@/lib/catalog/normalize';
import { localizedStore } from '@/lib/i18n/display';
import type { Language } from '@/lib/i18n/language';
import { messages } from '@/lib/i18n/messages';
import { comparableUnitPrice, type CheaperBasket } from '@/lib/shopping/cheaper-basket';

export const savingsCopy = {
  en: {
    apply: 'Apply these substitutions', keep: 'Keep the current basket', kept: 'I kept your current basket.',
    preview: 'Cheaper options for the same shopping list', applied: 'I applied the cheaper options',
    before: 'Before', after: 'After', saved: 'Savings', catalog: 'Catalog prices before delivery.',
    above: 'This total still exceeds the budget', within: 'This basket is within your budget',
    none: 'I found no cheaper verified basket for the same items and requirements.',
    kg: 'per kg', l: 'per L', unit: 'per unit', pack: 'per pack'
  },
  he: {
    apply: 'להחיל את ההחלפות', keep: 'להשאיר את הסל הקיים', kept: 'השארתי את הסל הקיים.',
    preview: 'חלופות זולות יותר לאותה רשימת קניות', applied: 'החלפתי לחלופות הזולות יותר',
    before: 'לפני', after: 'אחרי', saved: 'חיסכון', catalog: 'מחירוני החנויות לפני משלוח.',
    above: 'הסכום עדיין חורג מהתקציב', within: 'הסל עומד בתקציב שלך',
    none: 'לא נמצאה חלופה זולה יותר שאפשר לאמת עבור אותם פריטים ואותן דרישות.',
    kg: 'לק״ג', l: 'לליטר', unit: 'ליחידה', pack: 'לאריזה'
  },
  ar: {
    apply: 'طبّق هذه البدائل', keep: 'احتفظ بالسلة الحالية', kept: 'أبقيت سلتك الحالية.',
    preview: 'بدائل أرخص لقائمة المشتريات نفسها', applied: 'طبّقت البدائل الأرخص',
    before: 'قبل', after: 'بعد', saved: 'التوفير', catalog: 'أسعار القوائم قبل التوصيل.',
    above: 'لا يزال الإجمالي يتجاوز الميزانية', within: 'هذه السلة ضمن ميزانيتك',
    none: 'لم أجد سلة أرخص مؤكدة للمنتجات والمتطلبات نفسها.',
    kg: 'للكيلوغرام', l: 'للتر', unit: 'للوحدة', pack: 'للعبوة'
  },
  ru: {
    apply: 'Применить эти замены', keep: 'Оставить текущую корзину', kept: 'Текущая корзина сохранена.',
    preview: 'Более дешёвые варианты для того же списка', applied: 'Я применил более дешёвые замены',
    before: 'До', after: 'После', saved: 'Экономия', catalog: 'Цены по прайс-листам без доставки.',
    above: 'Сумма всё ещё превышает бюджет', within: 'Эта корзина укладывается в бюджет',
    none: 'Подтверждённой более дешёвой корзины с теми же товарами и требованиями не найдено.',
    kg: 'за кг', l: 'за л', unit: 'за шт.', pack: 'за упаковку'
  }
};

export function savingsMessage(compare: CheaperBasket, language: Language, applied: boolean, aboveBudget: boolean): string {
  const t = savingsCopy[language];
  const format = (amount: number) => formatIls(amount, language);
  const store = (basket: CheaperBasket['before']) => localizedStore(messages[language], storeDisplayName(basket.retailer, basket.storeId));
  const products = (lines: BasketProductLine[]) => lines.map(product => {
    const unit = comparableUnitPrice(product.listedUnitPriceIls, product.package.quantity, product.package.unit);
    return `${product.packageCount} × ${product.productName} (${format(unit.price)} ${t[unit.basis]})`;
  }).join(' + ');
  return [
    `**${applied ? t.applied : t.preview}**`,
    `${t.before} ${format(compare.before.totalPriceIls)} (${store(compare.before)}) · ${t.after} ${format(compare.after.totalPriceIls)} (${store(compare.after)}) · **${t.saved} ${format(compare.savingsIls)}**`,
    compare.changes.map(change => `- ${t.before} ${products(change.before.products)} · ${format(change.before.totalPriceIls)}\n  ${t.after} ${products(change.after.products)} · ${format(change.after.totalPriceIls)}`).join('\n'),
    aboveBudget ? t.above : '',
    t.catalog
  ].filter(Boolean).join('\n\n');
}

export function readSavingsAnswer(input: string, language: Language, yes: boolean, no: boolean): 'apply' | 'keep' | null {
  const t = savingsCopy[language];
  if (yes || input === t.apply.toLowerCase() || /^(?:apply|apply them|תיישם|תיישמי|כן תחליף|طبّق|طبق|применить)$/iu.test(input)) return 'apply';
  if (no || input === t.keep.toLowerCase()) return 'keep';
  return null;
}
