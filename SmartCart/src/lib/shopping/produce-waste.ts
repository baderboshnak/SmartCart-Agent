import { normalizeAmount } from '@engine/smartcart-package.mjs';
import type { z } from 'zod';
import type { CompareProduceWasteArgsSchema } from '@/lib/agent/schemas';
import { storeDisplayName } from '@/lib/catalog/normalize';
import { formatIls } from '@/lib/client/format';
import { localizedStore } from '@/lib/i18n/display';
import type { Language } from '@/lib/i18n/language';
import { messages } from '@/lib/i18n/messages';
import { ValidationError } from '@/lib/shared/errors';
import type { Cart, CartCalculation } from '@/lib/shared/types';
import { applyCartOperations } from './cart-ops';
import { mealMenu } from './meal-menu';
import type { CartPipeline } from './pipeline';
import { validateRecipePlan } from './request-items';

type Plan = z.infer<typeof CompareProduceWasteArgsSchema>;

function quotePlan(calculation: CartCalculation, itemId: string) {
  if (!calculation.verification.passed) return { status: 'VERIFICATION_FAILED' as const };
  const index = calculation.itemIds.indexOf(itemId);
  const offers = calculation.result.storeComparisons.flatMap(({ cheapest: basket }) => {
    const line = basket.items.find(item => item.itemIndex === index);
    const product = line?.products[0];
    if (!line || !product || line.packageCount !== 1 || line.purchasedQuantity.unit !== 'g') return [];
    return [{
      store: storeDisplayName(basket.retailer, basket.storeId),
      totalIls: basket.totalPriceIls,
      product: product.productName,
      packageGrams: line.purchasedQuantity.amount,
      leftoverGrams: line.overbuy?.amount ?? 0
    }];
  });
  offers.sort((left, right) => left.packageGrams - right.packageGrams || left.totalIls - right.totalIls);
  return offers[0] ? { status: 'COMPLETE' as const, ...offers[0] } : { status: 'NO_COMPLETE_BASKET' as const };
}

export async function compareProduceWaste(cart: Cart, args: Plan, source: string, pipeline: CartPipeline) {
  const produceLines = [args.firstMeal, args.secondMeal].map(meal => {
    const lines = meal.ingredients.filter(item => item.coreSearchTerm === args.produce && !item.optional);
    const line = lines[0];
    const amount = line && normalizeAmount(line.quantity.amount, line.quantity.unit);
    if (lines.length !== 1 || !line || amount?.family !== 'mass' || amount.amountBase <= 0) {
      throw new ValidationError('Give each meal one required line for the same produce, with a positive amount in grams or kilograms.');
    }
    return { line, grams: amount.amountBase };
  });
  const menuTitle = `${args.firstMeal.dish} + ${args.secondMeal.dish}`.slice(0, 80);
  const combined = mealMenu({ ...args, title: menuTitle, meals: [args.firstMeal, args.secondMeal] });
  const shared = combined.ingredients.filter(item => item.coreSearchTerm === args.produce);
  if (shared.length !== 1 || combined.uses(shared[0]!.name)?.length !== 2) {
    throw new ValidationError('Use the same produce name and constraints in both meals so they use the same purchase.');
  }
  const first = produceLines[0]!;
  const second = produceLines[1]!;
  const formats = [
    { meals: [args.firstMeal], title: args.firstMeal.dish, ingredients: args.firstMeal.ingredients, grams: first.grams, produce: first.line.name },
    { meals: [args.firstMeal, args.secondMeal], title: menuTitle, ingredients: combined.ingredients, grams: first.grams + second.grams, produce: shared[0]!.name }
  ] as const;
  const calculate = async (format: typeof formats[number]) => {
    const recipe = validateRecipePlan({ requestText: args.requestText, dish: format.title, servings: args.servings,
      servingsSource: args.servingsSource, ingredients: format.ingredients }, source);
    const draft = { ...cart, items: [], recipePlans: [], selectedStoreKey: null, budget: null, calculation: null, mode: 'cheapest' as const };
    const { cart: preview } = applyCartOperations(draft, [{ op: 'add_recipe', ...recipe }]);
    const produce = preview.items.find(item => item.product === format.produce)!;
    const calculation = await pipeline.calculate(preview, produce.id);
    return { meals: format.meals.map(meal => meal.dish), estimatedUseGrams: format.grams, ...quotePlan(calculation, produce.id) };
  };
  const [oneMeal, twoMeals] = await Promise.all([calculate(formats[0]), calculate(formats[1])]);
  return { oneMeal, twoMeals };
}

const copy = {
  en: {
    one: 'One meal', smaller: 'One meal with a smaller pack', two: 'Two meals from one pack', pack: 'Pack', use: 'Estimated use', left: 'Estimated leftovers',
    unavailable: 'I found no complete basket using one pack for this plan.', failed: 'I could not verify this basket.',
    equal: 'Both baskets use the same pack size.', priceNote: 'Catalog prices before delivery.'
  },
  he: {
    one: 'ארוחה אחת', smaller: 'ארוחה אחת עם אריזה קטנה יותר', two: 'שתי ארוחות מאותה אריזה', pack: 'אריזה', use: 'כמות משוערת למנות', left: 'צפוי להישאר',
    unavailable: 'לא נמצא סל מלא עם אריזה אחת לתפריט הזה.', failed: 'לא ניתן היה לאמת את הסל הזה.',
    equal: 'בשני הסלים גודל האריזה זהה.', priceNote: 'המחירים לפי מחירון החנות, לפני משלוח.'
  },
  ar: {
    one: 'وجبة واحدة', smaller: 'وجبة واحدة بعبوة أصغر', two: 'وجبتان من عبوة واحدة', pack: 'العبوة', use: 'الاستخدام المقدّر', left: 'المتبقي المقدّر',
    unavailable: 'لم أجد سلة مكتملة تستخدم عبوة واحدة لهذه الخطة.', failed: 'تعذّر التحقق من هذه السلة.',
    equal: 'السلتان تستخدمان عبوة بالحجم نفسه.', priceNote: 'أسعار الكتالوج قبل التوصيل.'
  },
  ru: {
    one: 'Одно блюдо', smaller: 'Одно блюдо с меньшей упаковкой', two: 'Два блюда из одной упаковки', pack: 'Упаковка', use: 'Примерный расход', left: 'Примерный остаток',
    unavailable: 'Полной корзины с одной упаковкой для этого плана не нашлось.', failed: 'Проверить эту корзину не удалось.',
    equal: 'В обеих корзинах упаковки одинакового размера.', priceNote: 'Цены по каталогу без доставки.'
  }
};

export function produceWasteMessage(result: Awaited<ReturnType<typeof compareProduceWaste>>, language: Language): string {
  const t = copy[language];
  const format = new Intl.NumberFormat(language, { maximumFractionDigits: 3 });
  const grams = (value: number) => `${format.format(value)} ${messages[language].units.g}`;
  const line = (title: string, plan: typeof result.oneMeal) => {
    const header = `**${title}** · ${plan.meals.join(' + ')}`;
    if (plan.status !== 'COMPLETE') return `${header}\n\n${plan.status === 'VERIFICATION_FAILED' ? t.failed : t.unavailable}`;
    const store = localizedStore(messages[language], plan.store);
    return `${header}\n\n${store} · **${formatIls(plan.totalIls, language)}**. ${t.pack} · ${plan.product} (${grams(plan.packageGrams)}). ${t.use} ${grams(plan.estimatedUseGrams)}. **${t.left} ${grams(plan.leftoverGrams)}**.`;
  };
  const { oneMeal, twoMeals } = result;
  const sizeDifference = oneMeal.status === 'COMPLETE' && twoMeals.status === 'COMPLETE'
    ? oneMeal.packageGrams - twoMeals.packageGrams : null;
  return [line(sizeDifference !== null && sizeDifference < 0 ? t.smaller : t.one, oneMeal), line(t.two, twoMeals),
    ...(sizeDifference === 0 ? [t.equal] : []), t.priceNote].join('\n\n');
}
