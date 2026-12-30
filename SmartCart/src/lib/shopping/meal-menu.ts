import { normalizeAmount } from '@engine/smartcart-package.mjs';
import type { z } from 'zod';
import type { MealMenuArgsSchema } from '@/lib/agent/schemas';
import { ValidationError } from '@/lib/shared/errors';

type Menu = z.infer<typeof MealMenuArgsSchema>;
type Ingredient = Menu['meals'][number]['ingredients'][number];
type ServingGroup = Menu['meals'][number]['servingGroup'];
const key = (value: string) => value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
const VEGAN_WORD = /(?<!\p{L})(?:vegan|טבעוני(?:ת|ים|ות)?|نباتي صرف|نباتية صرفة|веган(?:ка)?)(?!\p{L})/iu;
const NON_VEGAN = /(?:non[- ]vegan|not vegan|לא טבעוני|غير نباتي|невеган)/iu;
const MILD_REQUEST = /(?:no spice|no spicy|(?:doesn['’]t|does not) eat spicy|not spicy|no heat|non[- ]spicy|לא או(?:כל|כלת) חריף|בלי חריף|לא חריף|ללא חריף|غير حار|لا يأكل الحار|не ест острое|без острого)/iu;
const MILD_LABEL = /(?:non[- ]spicy|not spicy|mild|לא חריף|ללא חריף|בלי חריף|غير حار|неостр\p{L}*)/giu;
const ANIMAL = /(?<!\p{L})(?:beef|meat|pork|chicken|fish|cheese|milk|cream|yogurt|eggs?|butter|honey|בשר|עוף|דג(?:ים)?|גבינ[הת]|חלב|שמנת|יוגורט|ביצ(?:ה|ים)|חמאה|דבש|мясо|курица|рыба|сыр|молоко|яйца|لحم|دجاج|جبن|بيض|حليب)(?!\p{L})/iu;
const SPICY = /(?<!\p{L})(?:spicy|hot sauce|hot peppers?|chili (?:peppers?|powder|flakes)|jalapeños?|חריפ[היםות]*|פלפל חריף|ג['׳]לפניו|סחוג|אריסה|حار|остр\p{L}*)(?!\p{L})/iu;
const PACKAGED_BASE = /tortillas?|sauce|bread|wraps?|טורטיות|טורטיי?ה|רוטב|לחם|тортиль|соус|хлеб|تورتيلا|صلصة|خبز/iu;

function measurement(quantity: Ingredient['quantity']): Ingredient['quantity'] | null {
  if (quantity.amount <= 0 || quantity.unit === 'unspecified') return null;
  if (!['l', 'ml', 'kg', 'g'].includes(quantity.unit)) return { amount: quantity.amount, unit: quantity.unit };
  const normalized = normalizeAmount(quantity.amount, quantity.unit);
  return normalized && normalized.base !== 'm' ? { amount: normalized.amountBase, unit: normalized.base } : { amount: quantity.amount, unit: quantity.unit };
}

/** Sum each meal's explicit consumption before the quantity engine rounds to sold packages. */
export function mealMenu(args: Menu) {
  const meals = args.meals.map(meal => meal.dish);
  if (new Set(meals.map(key)).size !== meals.length) throw new ValidationError('Give each meal a distinct name.');
  const shared = args.meals.filter(meal => meal.servingGroup === 'sharedBase');
  if (args.meals.some(meal => meal.servingGroup) &&
      (shared.length !== 1 || args.meals.some(meal => !meal.servingGroup || meal.ingredients.every(ingredient => ingredient.optional)))) {
    throw new ValidationError('Give the shared meal one base and separate toppings, each with at least one ingredient to buy.');
  }
  const vegan = args.requestText.match(VEGAN_WORD)?.[0];
  const mild = MILD_REQUEST.test(args.requestText);
  const groups = new Map<string, { ingredient: Ingredient; meals: string[]; servingGroup: ServingGroup }>();
  for (const meal of args.meals) {
    for (const source of meal.ingredients) {
      const names = `${source.name} ${source.coreSearchTerm}`;
      const base = meal.servingGroup === 'sharedBase';
      const containsAnimalIngredient = ANIMAL.test(names);
      const veganVariant = containsAnimalIngredient && VEGAN_WORD.test(source.name) && !NON_VEGAN.test(names);
      if (base && vegan && containsAnimalIngredient && !veganVariant) {
        throw new ValidationError('Keep animal products out of the shared vegan base. Add them only as separate toppings.');
      }
      if (base && mild && SPICY.test(names.replace(MILD_LABEL, ''))) {
        throw new ValidationError('Keep spicy ingredients out of the shared base and serve them separately.');
      }
      const packagedBase = base && vegan && (veganVariant || PACKAGED_BASE.test(names));
      const ingredient = packagedBase && !source.requirements?.some(value => key(value) === key(vegan))
        ? { ...source, requirements: [...(source.requirements ?? []), vegan] } : source;
      const quantity = measurement(ingredient.quantity);
      const requirements = (ingredient.requirements ?? []).map(key).sort();
      const preferences = (ingredient.preferences ?? []).map(key).sort();
      const id = quantity && !ingredient.optional
        ? JSON.stringify([key(ingredient.coreSearchTerm), key(ingredient.name), quantity.unit, requirements, preferences])
        : String(groups.size);
      const existing = groups.get(id);
      if (!existing || !quantity) {
        groups.set(id, { ingredient: { ...ingredient, quantity: quantity ?? ingredient.quantity }, meals: [meal.dish], servingGroup: meal.servingGroup });
      } else {
        existing.ingredient.quantity.amount = Number((existing.ingredient.quantity.amount + quantity.amount).toFixed(9));
        if (!existing.meals.includes(meal.dish)) existing.meals.push(meal.dish);
        if (base) existing.servingGroup = 'sharedBase';
      }
    }
  }
  const ingredients: Ingredient[] = [];
  const uses = new Map<string, string[]>();
  const servingGroups = new Map<string, ServingGroup>();
  for (const { ingredient, meals: usedBy, servingGroup } of groups.values()) {
    const { name, quantity } = ingredient;
    let label = name;
    if (uses.has(key(label))) label = `${name.slice(0, 48)} (${usedBy.join(', ').slice(0, 25)})`;
    if (uses.has(key(label))) label = `${label.slice(0, 73)} #${ingredients.length + 1}`;
    const measured = quantity.amount > 100_000 && (quantity.unit === 'g' || quantity.unit === 'ml')
      ? { amount: quantity.amount / 1000, unit: quantity.unit === 'g' ? 'kg' as const : 'l' as const } : quantity;
    ingredients.push({ ...ingredient, name: label, quantity: measured });
    uses.set(key(label), usedBy);
    servingGroups.set(key(label), servingGroup);
  }
  return { meals, ingredients, uses: (ingredient: string) => uses.get(key(ingredient)), servingGroup: (ingredient: string) => servingGroups.get(key(ingredient)) };
}
