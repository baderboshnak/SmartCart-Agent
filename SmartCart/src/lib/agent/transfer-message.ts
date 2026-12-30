import { formatIls } from '@/lib/client/format';
import { localizedStore } from '@/lib/i18n/display';
import type { Language } from '@/lib/i18n/language';
import { messages } from '@/lib/i18n/messages';

const copy = {
  en: {
    ready: 'Your basket is ready to move:',
    one: 'Press the button below. I’ll check the products and open the basket on the store’s site in a new tab. You pay there.',
    many: 'Press the button of each store below. I’ll check the products and open each basket on that store’s site in a new tab. You pay there.'
  },
  he: {
    ready: 'הסל מוכן להעברה:',
    one: 'לחצו על הכפתור כאן למטה. אבדוק את המוצרים ואפתח את הסל באתר החנות בלשונית חדשה. התשלום מתבצע שם.',
    many: 'לחצו על הכפתור של כל חנות כאן למטה. אבדוק את המוצרים ואפתח כל סל באתר של אותה חנות בלשונית חדשה. התשלום מתבצע שם.'
  },
  ar: {
    ready: 'السلة جاهزة للنقل:',
    one: 'اضغط على الزر في الأسفل. سأتحقق من المنتجات وأفتح السلة في موقع المتجر في علامة تبويب جديدة. الدفع يتم هناك.',
    many: 'اضغط على زر كل متجر في الأسفل. سأتحقق من المنتجات وأفتح كل سلة في موقع متجرها في علامة تبويب جديدة. الدفع يتم هناك.'
  },
  ru: {
    ready: 'Корзина готова к переносу:',
    one: 'Нажмите кнопку ниже. Я проверю товары и открою корзину на сайте магазина в новой вкладке. Оплата происходит там.',
    many: 'Нажмите кнопку каждого магазина ниже. Я проверю товары и открою каждую корзину на сайте её магазина в новой вкладке. Оплата происходит там.'
  }
} satisfies Record<Language, { ready: string; one: string; many: string }>;

/** What the customer reads or hears with the transfer button. Browsers open a store's tab only from a click. */
export function transferMessage(parts: ReadonlyArray<{ storeName: string; totalPriceIls: number }>, language: Language): string {
  const t = copy[language];
  const baskets = parts.map(part => `**${localizedStore(messages[language], part.storeName)}** · ${formatIls(part.totalPriceIls, language)}`);
  return `${t.ready} ${baskets.join(' + ')}\n\n${parts.length > 1 ? t.many : t.one}`;
}
