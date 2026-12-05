import { tokenize } from '@engine/smartcart-search.mjs';
import type { Language } from '@/lib/i18n/language';
import type { PendingClarification, ShoppingContinuation } from '@/lib/shared/types';

const copy = {
  en: {
    cart: 'You already have items in your cart. Where should these new items go?',
    append: 'Add to my current cart', replace: 'Replace with a new cart', keep: 'Keep my cart as it is',
    pantry: 'I have **{product}** in your shopping memory. Do you still have enough at home?',
    owned: 'Use what I have', buy: 'Add it to my shopping list', kept: 'I kept your current cart.'
  },
  he: {
    cart: 'יש כבר פריטים בסל. מה לעשות עם הקנייה החדשה?',
    append: 'להוסיף לסל הקיים', replace: 'להחליף בסל חדש', keep: 'להשאיר את הסל כפי שהוא',
    pantry: 'שמרתי שיש לך **{product}**. עדיין יש לך מספיק בבית?',
    owned: 'להשתמש במה שיש לי', buy: 'להוסיף לרשימת הקניות', kept: 'השארתי את הסל כפי שהוא.'
  },
  ar: {
    cart: 'لديك منتجات في السلة الحالية. ماذا تريد أن تفعل بالمشتريات الجديدة؟',
    append: 'أضف إلى السلة الحالية', replace: 'استبدلها بسلة جديدة', keep: 'اترك السلة كما هي',
    pantry: 'سجّلت أن لديك **{product}**. هل ما زال لديك ما يكفي في البيت؟',
    owned: 'استخدم الموجود لدي', buy: 'أضف إلى قائمة المشتريات', kept: 'تركت سلتك كما هي.'
  },
  ru: {
    cart: 'В корзине уже есть товары. Что сделать с новыми покупками?',
    append: 'Добавить в текущую корзину', replace: 'Заменить новой корзиной', keep: 'Оставить корзину как есть',
    pantry: 'Вы сообщали, что у вас есть **{product}**. Его ещё достаточно дома?',
    owned: 'Использовать то, что есть', buy: 'Добавить в список покупок', kept: 'Я оставил корзину как есть.'
  }
};

export const keptCartMessage = (language: Language) => copy[language].kept;

export function cartQuestion(language: Language, flow: ShoppingContinuation, itemsVersion: number): PendingClarification {
  const t = copy[language];
  return { question: t.cart, options: [t.append, t.replace, t.keep], confirmation: 'cart', continuation: { ...flow, itemsVersion } };
}

export function pantryQuestion(language: Language, flow: ShoppingContinuation, topic: string, product: string): PendingClarification {
  const t = copy[language];
  return { question: t.pantry.replace('{product}', () => product), options: [t.owned, t.buy], confirmation: 'pantry', continuation: flow, pantryTopic: topic };
}

export function readConfirmation(pending: PendingClarification | null, answer: string, yes: boolean, no: boolean): ShoppingContinuation | 'keep' | undefined {
  const flow = pending?.continuation;
  if (!flow || !pending?.confirmation) return;
  const index = /^[1-3]$/u.test(answer) && Number(answer) <= pending.options.length
    ? Number(answer) - 1 : pending.options.findIndex(option => option.normalize('NFKC').toLowerCase() === answer);
  if (pending.confirmation === 'cart') {
    if (index === 2 || no || /^(?:keep it|cancel|להשאיר|ביטול|إلغاء|отмена)$/iu.test(answer)) return 'keep';
    if (index === 0 || /^(?:add|append|existing cart|תוסיף לסל|סל קיים|السلة الحالية|в текущую корзину)$/iu.test(answer)) return { ...flow, destination: 'append' };
    if (index === 1 || /^(?:new cart|replace|סל חדש|עגלה חדשה|سلة جديدة|новая корзина|новую корзину)$/iu.test(answer)) return { ...flow, destination: 'replace' };
    return;
  }
  if (pending.pantryTopic && (index >= 0 || yes || no)) {
    return { ...flow, pantryAnswers: { ...flow.pantryAnswers, [pending.pantryTopic]: index === 0 || yes } };
  }
}

/** The names a cart line or a new line is known by: its product, search terms and core search term. */
export interface NamedLine {
  product?: string;
  name?: string;
  coreSearchTerm?: string;
  searchTerms?: readonly string[];
  original?: { product: string } | null;
}

/** The product type of each name: its first word ("שניצל חזה" -> "שניצל"). */
function productTypes(line: NamedLine): string[] {
  const names = [line.product, line.name, line.coreSearchTerm, line.original?.product, ...(line.searchTerms ?? [])];
  return names.flatMap(name => tokenize(name ?? '').filter(word => /\p{L}/u.test(word) && word.length > 1).slice(0, 1));
}

/**
 * Whether a new line names a product type the cart already has ("שניצל" in the cart, "שניצל חזה"
 * now). Only then is it unclear whether the customer adds to the cart or starts a new one; a new
 * product type simply joins the cart.
 */
export function repeatsCartProduct(cartItems: readonly NamedLine[], newLines: readonly NamedLine[]): boolean {
  const inCart = new Set(cartItems.flatMap(productTypes));
  return newLines.some(line => productTypes(line).some(type => inCart.has(type)));
}

export function explicitlyAddsToCart(text: string): boolean {
  return /(?<!\p{L})(?:add(?: it| them)?(?: to (?:my|the|this) cart)?|separate plan|additional plan|תוסי[פף](?:י|ו)?|להוסיף|ת[ו]?כנית נוספת|أضف|ضيف|ضيفي|خطة إضافية|добав(?:ь|ьте|ить)|отдельный план)(?!\p{L})/iu.test(text);
}
