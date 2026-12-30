import type { Language } from '@/lib/i18n/language';
import type { PantryCheck, PendingClarification, QuestionForm, ShoppingContinuation } from '@/lib/shared/types';
import { FORM_SEPARATOR } from '@/lib/shared/question-form';
import { readShoppingChoice, type ShoppingChoiceReply } from './shopping-choices';
import { cartQuestion, readCartAnswer } from './shopping-continuation';

const copy = {
  en: {
    intro: 'A few quick details before I build the list:',
    one: 'I have **{product}** in your shopping memory. Do you still have enough at home?',
    owned: 'Use what I have', buy: 'Add it to my shopping list',
    many: 'Do you still have enough of these at home?', hint: 'Tick or tell me what you have. I’ll add the rest to your shopping list.',
    haveAll: 'I have everything', buyAll: 'Buy everything', have: 'At home', toBuy: 'To buy', submit: 'Send answers'
  },
  he: {
    intro: 'כמה פרטים קצרים לפני הכנת הרשימה:',
    one: 'שמרתי שיש לך **{product}**. עדיין יש לך מספיק בבית?',
    owned: 'להשתמש במה שיש לי', buy: 'להוסיף לרשימת הקניות',
    many: 'ממה עדיין יש לך מספיק בבית?', hint: 'אפשר לסמן או להגיד לי מה יש. את השאר אוסיף לרשימת הקניות.',
    haveAll: 'יש לי הכול', buyAll: 'לקנות הכול', have: 'יש בבית', toBuy: 'לקנות', submit: 'שליחת התשובות'
  },
  ar: {
    intro: 'بعض التفاصيل السريعة قبل إعداد القائمة:',
    one: 'سجّلت أن لديك **{product}**. هل ما زال لديك ما يكفي في البيت؟',
    owned: 'استخدم الموجود لدي', buy: 'أضف إلى قائمة المشتريات',
    many: 'ما الذي ما زال لديك منه ما يكفي في البيت؟', hint: 'حدّد أو أخبرني بما لديك، وسأضيف الباقي إلى قائمة المشتريات.',
    haveAll: 'لدي كل شيء', buyAll: 'اشترِ كل شيء', have: 'في البيت', toBuy: 'للشراء', submit: 'إرسال الإجابات'
  },
  ru: {
    intro: 'Несколько деталей, прежде чем я составлю список:',
    one: 'Вы сообщали, что у вас есть **{product}**. Его ещё достаточно дома?',
    owned: 'Использовать то, что есть', buy: 'Добавить в список покупок',
    many: 'Чего из этого дома ещё достаточно?', hint: 'Отметьте или скажите, что у вас есть. Остальное я добавлю в список покупок.',
    haveAll: 'Всё есть', buyAll: 'Купить всё', have: 'Есть дома', toBuy: 'Купить', submit: 'Отправить ответы'
  }
};

const plain = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const bullets = (values: readonly string[]) => values.map(value => `- ${value}`).join('\n');

/**
 * Everything SmartCart still needs to know, asked in one message: which option to make, which
 * remembered products are still at home, and where the new items go.
 */
export function detailsQuestion(language: Language, input: {
  flow: ShoppingContinuation;
  pantry: PantryCheck[];
  /** The cart's itemsVersion when the customer also has to say where the new items go. */
  cartVersion?: number;
  /** The menu of options, or "same as last time?", to ask together with the rest. */
  choice?: PendingClarification;
  /** The pantry topics each option of that menu uses. Undefined when its ingredients are not known. */
  uses?: ReadonlyArray<readonly string[] | undefined>;
}): PendingClarification {
  const { pantry, cartVersion, choice, uses } = input;
  const t = copy[language];
  const cart = cartVersion === undefined ? undefined : cartQuestion(language, { ...input.flow, destination: undefined }, cartVersion);
  const flow = cart?.continuation ?? input.flow;
  if (!pantry.length && !(choice && cart)) return choice ?? cart!;
  if (pantry.length === 1 && !choice && !cart) {
    return { question: t.one.replace('{product}', () => pantry[0]!.product), options: [t.owned, t.buy],
      confirmation: 'pantry', continuation: flow, pantryItems: pantry };
  }
  const products = pantry.map(entry => entry.product);
  const menu = choice?.shopping;
  // Asking for other options is the last button, and nothing needs checking for it yet.
  const perOption = menu && choice.options.map((_, index) => index >= menu.options.length ? []
    : pantry.filter(entry => uses?.[index]?.includes(entry.topic) ?? true).map(entry => entry.product));
  const form: QuestionForm = {
    language,
    intro: choice?.question ?? t.intro,
    groups: [
      ...(choice ? [{ id: menu?.differentButton ? 'repeat' as const : 'choice' as const, options: choice.options }] : []),
      ...(cart ? [{ id: 'cart' as const, title: cart.question, options: cart.options }] : [])
    ],
    ...(products.length ? { checklist: { title: t.many, hint: t.hint, items: products, have: t.have, buy: t.toBuy,
      ...(perOption ? { perOption } : {}) } } : {}),
    submit: t.submit
  };
  return {
    // The full text is what voice reads out and what stays in the conversation.
    question: [form.intro, ...(products.length ? [`${t.many}\n${bullets(products)}\n${t.hint}`] : []),
      ...(cart ? [`${cart.question}\n${bullets(cart.options)}`] : [])].join('\n\n'),
    options: form.groups.length ? [] : [t.haveAll, t.buyAll],
    ...(menu ? { shopping: menu } : { confirmation: 'pantry' as const }),
    continuation: flow, pantryItems: pantry, form
  };
}

export interface DetailAnswers {
  /** An omitted list leaves the pantry question open. An empty list means buy everything. */
  atHome?: number[];
  cart?: 'append' | 'replace' | 'keep';
  /** Position of the picked option in the menu. null when the customer wants to see other options. */
  choice?: number | null;
}

/** Turn the answers into the decisions the original request continues with. */
export function applyDetails(pending: PendingClarification, answers: DetailAnswers):
  { flow: ShoppingContinuation; shoppingChoice?: ShoppingChoiceReply } | 'keep' | undefined {
  if (!pending.continuation) return;
  if (answers.cart === 'keep') return 'keep';
  const menu = pending.shopping;
  // Without a word about it, the last choice stays. A menu of new options still needs a pick.
  const choice = answers.choice === undefined && menu?.differentButton ? 0 : answers.choice;
  const selection = menu && typeof choice === 'number' ? menu.options[choice] : undefined;
  const checked = choice === undefined ? undefined
    : pending.form?.checklist?.perOption?.[choice ?? menu?.options.length ?? 0] ?? (choice === null ? [] : undefined);
  const pantryAnswers = { ...pending.continuation.pantryAnswers };
  const atHome = answers.atHome;
  if (atHome) pending.pantryItems?.forEach(({ topic, product }, index) => {
    // A product the picked option does not use was not really asked about.
    if (atHome.includes(index)) pantryAnswers[topic] = true;
    else if (!checked || checked.includes(product)) pantryAnswers[topic] = false;
  });
  const flow: ShoppingContinuation = {
    ...pending.continuation, pantryAnswers,
    ...(atHome && pending.pantryItems?.length && (!menu || selection?.ingredients?.length) ? { pantryAsked: true } : {}),
    ...(answers.cart ? { destination: answers.cart } : {})
  };
  const shoppingChoice = !menu ? flow.selected : choice === null || selection ? { menu, selection: selection ?? null } : undefined;
  return { flow, ...(shoppingChoice ? { shoppingChoice } : {}) };
}

/** Read a submitted form, a tapped button or a plain yes/no. Any other wording is left to the agent. */
export function readDetails(pending: PendingClarification, text: string, answer: string, yes: boolean, no: boolean): DetailAnswers | undefined {
  const items = pending.pantryItems ?? [];
  const all = items.map((_, index) => index);
  const { form } = pending;
  const cartOptions = form?.groups.find(group => group.id === 'cart')?.options;
  if (form) {
    const read: DetailAnswers = {};
    const understood = text.split('\n').filter(line => line.trim()).every(raw => {
      const line = plain(raw);
      const choice = form.groups.find(group => group.id !== 'cart')?.options.findIndex(option => plain(option) === line) ?? -1;
      if (choice >= 0) {
        read.choice = choice < (pending.shopping?.options.length ?? 0) ? choice : null;
        return true;
      }
      const cart = cartOptions?.findIndex(option => plain(option) === line) ?? -1;
      if (cart >= 0) {
        read.cart = (['append', 'replace', 'keep'] as const)[cart];
        return true;
      }
      const { checklist } = form;
      if (!checklist) return false;
      const have = `${plain(checklist.have)}: `;
      if (!line.startsWith(have)) {
        const buy = `${plain(checklist.buy)}: `;
        if (!line.startsWith(buy)) return false;
        const named = line.slice(buy.length).split(FORM_SEPARATOR);
        if (!named.every(product => items.some(item => plain(item.product) === product))) return false;
        read.atHome ??= [];
        return true;
      }
      const named = line.slice(have.length).split(FORM_SEPARATOR);
      read.atHome = all.filter(index => named.includes(plain(items[index]!.product)));
      return read.atHome.length === named.length;
    });
    if (understood) return read;
  }
  if (pending.shopping) {
    // A bare number could mean an option or a product on the checklist.
    if (form?.checklist && /^\d$/u.test(answer)) return;
    const reply = readShoppingChoice(pending.shopping, answer, yes, no);
    return reply ? { choice: reply.selection && pending.shopping.options.indexOf(reply.selection) } : undefined;
  }
  const tapped = pending.options.findIndex(option => plain(option) === answer);
  // A bare number could mean a product on the checklist, so it only picks a button without one.
  const option = tapped < 0 && !form && /^[12]$/u.test(answer) ? Number(answer) - 1 : tapped;
  if (option === 0 || (!form && yes)) return { atHome: all };
  if (option === 1 || (!form && no)) return { atHome: [] };
  const cart = cartOptions && !/^\d$/u.test(answer) && readCartAnswer(cartOptions, answer, false);
  return cart ? { cart } : undefined;
}
