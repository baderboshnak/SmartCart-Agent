import type { Db } from 'mongodb';
import type { z } from 'zod';
import { requiredQualifiersIn } from '@engine/smartcart-request-coverage.mjs';
import { corroborateRequirement } from '@engine/smartcart-requirement-evidence.mjs';
import { findProductsByIds } from '@/lib/db/products.repository';
import { memoryKey, type ShoppingMemory } from '@/lib/db/shopping-memory.repository';
import { detectLanguage, type Language } from '@/lib/i18n/language';
import { ValidationError } from '@/lib/shared/errors';
import type { PendingClarification, ShoppingChoiceMenu } from '@/lib/shared/types';
import type { ShoppingChoicesArgsSchema } from './schemas';

const copy = {
  en: { choose: 'Which option would you like?', previous: 'Last time you chose', again: 'Would you like it again or something different?', same: 'Use my last choice', different: 'Show me other options' },
  he: { choose: 'באיזו אפשרות תרצו לבחור?', previous: 'בפעם הקודמת בחרתם', again: 'להשתמש שוב באותה בחירה או להציע אפשרויות אחרות?', same: 'אותה בחירה', different: 'הציעו אפשרויות אחרות' },
  ar: { choose: 'أي خيار تفضّل؟', previous: 'في المرة السابقة اخترت', again: 'هل تريد الخيار نفسه أم خيارات أخرى؟', same: 'الخيار نفسه', different: 'اعرض خيارات أخرى' },
  ru: { choose: 'Какой вариант вы выбираете?', previous: 'В прошлый раз вы выбрали', again: 'Повторить этот выбор или показать другие варианты?', same: 'Повторить прошлый выбор', different: 'Показать другие варианты' }
};

export type ShoppingChoiceReply = { menu: ShoppingChoiceMenu; selection: ShoppingChoiceMenu['options'][number] | null };

const OTHER_CHOICE = /^(?:different|something (?:different|else)|other options|another option|אחר|שונה|משהו אחר|אפשרות אחרת|אופציות אחרות|شيء آخر|خيارات أخرى|другой|другое|другие варианты)$/iu;
const SAME_CHOICE = /^(?:same|same one|same as last time|אותו|אותה|כמו בפעם הקודמת|نفسه|نفس الخيار|тот же|то же|как в прошлый раз)$/iu;
const ORDINALS = [
  /^(?:1|first|the first(?: one| option)?|ראשונ[הן]|הראשונ[הן]|الأول[ى]?|اول|перв(?:ый|ая|ое|ую))$/iu,
  /^(?:2|second|the second(?: one| option)?|שני(?:יה|ה)?|השני(?:יה|ה)?|الثاني[ة]?|втор(?:ой|ая|ое|ую))$/iu,
  /^(?:3|third|the third(?: one| option)?|שלישי(?:ת)?|השלישי(?:ת)?|الثالث[ة]?|трет(?:ий|ья|ье|ью))$/iu,
  /^(?:4|fourth|the fourth(?: one| option)?|רביעי(?:ת)?|הרביעי(?:ת)?|الرابع[ة]?|четв[её]рт(?:ый|ая|ое|ую))$/iu
];

export function needsSweetType(text: string): boolean {
  const sweets = /(?<!\p{L})(?:ממתקים|מתוקים|sweets|something sweet|حلوى|حلويات|شيء حلو|сладости|сладкое)(?!\p{L})/iu;
  const specific = /(?<!\p{L})(?:סוכריות|חטיף|שוקולד|גומי|עוגיות|candy|candies|chocolate|bar|gummies|cookies|شوكولاتة|شوكولا|سكاكر|بسكويت|конфет\p{L}*|шоколад\p{L}*|печень\p{L}*|батончик\p{L}*)(?!\p{L})/iu;
  const delegated = /(?<!\p{L})(?:choose for me|you choose|any kind|תבחר(?:י)?|כל סוג|לא משנה|اختار|اختر|любой вид|выбери)(?!\p{L})/iu;
  return sweets.test(text) && !specific.test(text) && !delegated.test(text);
}

export function needsRecipeChoice(text: string): boolean {
  const preparation = /(?<!\p{L})(?:make|bake|cook|prepare|להכין|לאפות|לבשל|تحضير|عمل|طبخ|приготовить|испечь|сварить)(?!\p{L})/iu;
  const selectedMethod = /(?<!\p{L})(?:with|using|classic|homemade dough|ready[- ]made|choose for me|you choose|surprise me|separate plan|עם|מבצק|קלאסי(?:ת)?|תבחר(?:י)?|איך שבא לך|זה לא משנה|باستخدام|مع|اختار|с готовым|с домашним|классическ\p{L}*|выбери)(?!\p{L})/iu;
  return preparation.test(text) && !selectedMethod.test(text);
}

export function readShoppingChoice(menu: ShoppingChoiceMenu, answer: string, affirmative: boolean, negative: boolean): ShoppingChoiceReply | null {
  if (menu.differentButton && (answer === memoryKey(menu.differentButton) || OTHER_CHOICE.test(answer) || negative)) {
    return { menu, selection: null };
  }
  const option = menu.options.find(entry => memoryKey(entry.button) === answer);
  const ordinal = !menu.differentButton ? menu.options[ORDINALS.findIndex(pattern => pattern.test(answer))] : undefined;
  const selection = option ?? ordinal ?? (menu.differentButton && (affirmative || SAME_CHOICE.test(answer)) ? menu.options[0] : undefined);
  return selection ? { menu, selection } : null;
}

export async function shoppingChoiceQuestion(db: Db, args: z.infer<typeof ShoppingChoicesArgsSchema>,
  sourceMessageId: string, language: Language, memory: ShoppingMemory[], showAlternatives: boolean): Promise<PendingClarification> {
  const topic = memoryKey(args.topic);
  const t = copy[language];
  const previous = memory.find(entry => entry.type === 'choice' && entry.topic === topic && entry.kind === args.kind);
  const header = { topic, kind: args.kind, requestText: args.requestText, sourceMessageId };
  const qualifiers = args.kind === 'product' ? requiredQualifiersIn(args.requestText) : [];
  const ids = [...(args.options ?? []).flatMap(option => option.productId ? [option.productId] : []),
    ...(previous?.type === 'choice' && previous.choice.productId ? [previous.choice.productId] : [])];
  const products = await findProductsByIds(db, ids);
  const fits = (id: string) => {
    const record = products.get(id);
    return Boolean(record?.productCode && qualifiers.every(value => corroborateRequirement(value, record, 'OTHER').result === 'MET'));
  };
  if (previous?.type === 'choice' && !showAlternatives && (!previous.choice.productId || fits(previous.choice.productId))) {
    const savedLanguage = detectLanguage(previous.choice.title) ?? detectLanguage(previous.choice.description);
    if (savedLanguage && savedLanguage !== language && !args.previousChoiceTranslation) {
      throw new ValidationError('Translate the saved choice into the current reply language using previousChoiceTranslation.');
    }
    const choice = savedLanguage && savedLanguage !== language
      ? { ...previous.choice, ...args.previousChoiceTranslation }
      : previous.choice;
    return {
      question: `${t.previous} **${choice.title}**. ${choice.description}\n\n${t.again}`,
      options: [t.same, t.different],
      shopping: { ...header, options: [{ ...choice, button: t.same }], differentButton: t.different }
    };
  }
  const options = (args.options ?? []).map(option => {
    if (showAlternatives && previous?.type === 'choice' &&
        (memoryKey(option.title) === memoryKey(previous.choice.title) ||
          (option.productId && option.productId === previous.choice.productId))) {
      throw new ValidationError('Show different choices from the product or preparation the customer used last time.');
    }
    // An exact product that is not a current catalog offer proving the request's qualifiers
    // is kept as a product type: the basket matching then chooses among the catalog's versions.
    if (option.productId && (args.kind !== 'product' || !fits(option.productId))) {
      const { productId: _unproven, ...productType } = option;
      return { ...productType, button: option.title };
    }
    const product = option.productId ? products.get(option.productId) : undefined;
    const description = product && !`${option.title} ${option.description}`.includes(product.name)
      ? `${option.description} (${product.name})` : option.description;
    return { ...option, description, button: option.title };
  });
  if (options.length < 2 || new Set(options.map(option => memoryKey(option.button))).size !== options.length) {
    throw new ValidationError('Give at least two distinct options with short titles and descriptions.');
  }
  return {
    question: `${t.choose}\n\n${options.map(option => `- **${option.title}** — ${option.description}`).join('\n')}`,
    options: options.map(option => option.button),
    shopping: { ...header, options }
  };
}
