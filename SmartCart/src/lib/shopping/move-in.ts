import type { z } from 'zod';
import type { MoveInBasketArgsSchema } from '@/lib/agent/schemas';
import type { Language } from '@/lib/i18n/language';
import type { MoveInState, MoveInSupply } from '@/lib/shared/move-in';
import { assertUserQuote } from './request-items';

type Request = z.infer<typeof MoveInBasketArgsSchema>;

const title = {
  he: 'סל ל־24 השעות הראשונות בדירה',
  en: 'First 24 hours in the new apartment',
  ar: 'سلّة أول 24 ساعة في الشقة الجديدة',
  ru: 'Покупки на первые 24 часа в новой квартире'
};

const supplies: Record<MoveInSupply, Record<Language, string> & { terms: string[] }> = {
  trashBags: { he: 'שקיות אשפה', en: 'trash bags', ar: 'أكياس نفايات', ru: 'мусорные пакеты', terms: ['שקיות אשפה', 'שקיות זבל'] },
  sponge: { he: 'ספוג לכלים', en: 'dish sponge', ar: 'إسفنجة للجلي', ru: 'губка для посуды', terms: ['ספוג כלים', 'סקוץ כלים', 'ספוג ניקוי'] },
  dishLiquid: { he: 'נוזל כלים', en: 'dishwashing liquid', ar: 'سائل جلي', ru: 'жидкость для мытья посуды', terms: ['נוזל כלים', 'נוזל לשטיפת כלים'] },
  dishwasherTabs: { he: 'טבליות למדיח', en: 'dishwasher tablets', ar: 'أقراص غسالة الصحون', ru: 'таблетки для посудомоечной машины', terms: ['טבליות למדיח', 'טבליות מדיח', 'קפסולות למדיח'] },
  laundryDetergent: { he: 'חומר כביסה', en: 'laundry detergent', ar: 'منظّف الغسيل', ru: 'средство для стирки', terms: ['ג׳ל כביסה', 'אבקת כביסה', 'נוזל כביסה'] },
  allPurposeCleaner: { he: 'חומר ניקוי רב־תכליתי', en: 'all-purpose cleaner', ar: 'منظّف متعدد الاستخدامات', ru: 'универсальное чистящее средство', terms: ['מנקה רב תכליתי', 'ספריי ניקוי כללי', 'חומר ניקוי כללי'] },
  paperTowels: { he: 'מגבות נייר', en: 'paper towels', ar: 'مناشف ورقية', ru: 'бумажные полотенца', terms: ['מגבות נייר', 'נייר מגבת'] },
  toiletPaper: { he: 'נייר טואלט', en: 'toilet paper', ar: 'ورق تواليت', ru: 'туалетная бумага', terms: ['נייר טואלט', 'נייר טואלט רך'] },
  handSoap: { he: 'סבון ידיים', en: 'hand soap', ar: 'صابون لليدين', ru: 'мыло для рук', terms: ['סבון ידיים', 'סבון לידיים'] }
};

export function moveInRecipe(args: Request, language: Language, previous?: MoveInState) {
  const owned = new Set(previous?.owned);
  for (const entry of args.owned ?? []) {
    assertUserQuote(args.requestText, entry.quote, 'Updating a household supply');
    if (entry.present) owned.add(entry.supply);
    else owned.delete(entry.supply);
  }
  const updated: MoveInState = { ...previous, language: previous?.language ?? language, owned: [...owned] };
  for (const key of ['dishwasher', 'washingMachine'] as const) {
    const evidence = args[key];
    if (evidence) {
      assertUserQuote(args.requestText, evidence.quote, 'Updating an appliance');
      updated[key] = evidence.present;
    }
  }
  const essentials: MoveInSupply[] = ['trashBags', 'sponge', updated.dishwasher ? 'dishwasherTabs' : 'dishLiquid',
    'allPurposeCleaner', 'paperTowels', 'toiletPaper', 'handSoap'];
  if (updated.washingMachine) essentials.push('laundryDetergent');
  return {
    updated,
    recipe: {
      dish: title[updated.language], servings: 1, servingsSource: 'ASSUMED' as const,
      ingredients: essentials.filter(key => !owned.has(key)).map(key => {
        const { terms, ...labels } = supplies[key];
        return { name: labels[updated.language], coreSearchTerm: terms[0]!, searchTerms: terms.slice(1), quantity: { amount: 1, unit: 'pack' as const } };
      })
    }
  };
}
