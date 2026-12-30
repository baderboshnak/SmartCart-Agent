import { searchWords } from '@engine/smartcart-search.mjs';
import type { Language } from '@/lib/i18n/language';
import type { PendingClarification, ShoppingContinuation } from '@/lib/shared/types';

const copy = {
  en: {
    cart: 'You already have items in your cart. Where should these new items go?',
    append: 'Add to my current cart', replace: 'Replace with a new cart', keep: 'Keep my cart as it is',
    kept: 'I kept your current cart.'
  },
  he: {
    cart: 'יש כבר פריטים בסל. מה לעשות עם הקנייה החדשה?',
    append: 'להוסיף לסל הקיים', replace: 'להחליף בסל חדש', keep: 'להשאיר את הסל כפי שהוא',
    kept: 'השארתי את הסל כפי שהוא.'
  },
  ar: {
    cart: 'لديك منتجات في السلة الحالية. ماذا تريد أن تفعل بالمشتريات الجديدة؟',
    append: 'أضف إلى السلة الحالية', replace: 'استبدلها بسلة جديدة', keep: 'اترك السلة كما هي',
    kept: 'تركت سلتك كما هي.'
  },
  ru: {
    cart: 'В корзине уже есть товары. Что сделать с новыми покупками?',
    append: 'Добавить в текущую корзину', replace: 'Заменить новой корзиной', keep: 'Оставить корзину как есть',
    kept: 'Я оставил корзину как есть.'
  }
};

export const keptCartMessage = (language: Language) => copy[language].kept;

export function cartQuestion(language: Language, flow: ShoppingContinuation, itemsVersion: number): PendingClarification {
  const t = copy[language];
  return { question: t.cart, options: [t.append, t.replace, t.keep], confirmation: 'cart', continuation: { ...flow, itemsVersion } };
}

export function readCartAnswer(options: readonly string[], answer: string, no: boolean): 'append' | 'replace' | 'keep' | undefined {
  const index = /^[1-3]$/u.test(answer) ? Number(answer) - 1 : options.findIndex(option => option.normalize('NFKC').toLowerCase() === answer);
  if (index === 2 || no || /^(?:keep it|cancel|להשאיר|ביטול|إلغاء|отмена)$/iu.test(answer)) return 'keep';
  if (index === 0 || /^(?:add|append|existing cart|תוסיף לסל|סל קיים|السلة الحالية|в текущую корзину)$/iu.test(answer)) return 'append';
  if (index === 1 || /^(?:new cart|replace|סל חדש|עגלה חדשה|سلة جديدة|новая корзина|новую корзину)$/iu.test(answer)) return 'replace';
}

export function readConfirmation(pending: PendingClarification | null, answer: string, no: boolean): ShoppingContinuation | 'keep' | undefined {
  if (!pending?.continuation || pending.confirmation !== 'cart') return;
  const destination = readCartAnswer(pending.options, answer, no);
  return destination === 'keep' ? 'keep' : destination && { ...pending.continuation, destination };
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
  return names.flatMap(name => searchWords(name ?? '').filter(word => /\p{L}/u.test(word) && word.length > 1).slice(0, 1));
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
