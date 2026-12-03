import type { Db } from 'mongodb';
import { getOrCreateCart, mutableFields, saveCart } from '@/lib/db/carts.repository';
import { closeToppingPoll, type ToppingPollDocument, type ToppingPollPlan } from '@/lib/db/topping-polls.repository';
import { ConflictError, ValidationError } from '@/lib/shared/errors';
import { applyCartOperations, type CartOperation } from './cart-ops';
import { mealMenu } from './meal-menu';
import type { CartPipeline } from './pipeline';
import { validateRecipePlan } from './request-items';

type RecipeOperation = Extract<CartOperation, { op: 'add_recipe' }>;

function groupRecipe(plan: ToppingPollPlan, counts: number[]): RecipeOperation {
  const servings = counts.reduce((total, count) => total + count, 0);
  const scale = (ingredient: ToppingPollPlan['base'][number], count: number) => ({
    ...ingredient, quantity: { ...ingredient.quantity, amount: Number((ingredient.quantity.amount * count).toFixed(9)) }
  });
  const menu = mealMenu({
    requestText: plan.requestText, title: plan.title, servings, servingsSource: 'ASSUMED',
    meals: [
      { dish: plan.title, servingGroup: 'sharedBase', ingredients: plan.base.map(ingredient => scale(ingredient, servings)) },
      ...plan.toppings.flatMap((topping, index) => counts[index] ? [{
        dish: topping.name, servingGroup: 'separateTopping' as const, ingredients: [scale(topping, counts[index]!)]
      }] : [])
    ]
  });
  const recipe = validateRecipePlan({
    requestText: plan.requestText, dish: plan.title, servings, servingsSource: 'ASSUMED', ingredients: menu.ingredients
  }, plan.requestText);
  return {
    op: 'add_recipe',
    plan: { ...recipe.plan, servingsSource: 'EXPLICIT' },
    ingredients: recipe.ingredients.map(ingredient => ({
      ...ingredient, servingGroup: menu.servingGroup(ingredient.name)
    }))
  };
}

export function validateToppingPollPlan(plan: ToppingPollPlan): void {
  if (new Set(plan.toppings.map(topping => topping.name.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' '))).size !== plan.toppings.length) {
    throw new ValidationError('Give each topping a distinct name.');
  }
  groupRecipe(plan, plan.toppings.map(() => 1));
}

function recipeFromVotes(poll: ToppingPollDocument): RecipeOperation {
  const votes = Object.values(poll.votes);
  const operation = groupRecipe(poll, poll.toppings.map(topping => votes.filter(id => id === topping.id).length));
  operation.plan.toppingPollId = poll._id;
  return operation;
}

/** The group snapshot is immutable once imported. Cart revision checks prevent duplicate writes. */
export async function importToppingPoll(db: Db, token: string, sessionId: string, ownerId: string, pipeline: CartPipeline) {
  const poll = await closeToppingPoll(db, token, ownerId);
  const alreadyImported = (cart: Awaited<ReturnType<typeof getOrCreateCart>>) =>
    cart.recipePlans.some(plan => plan.toppingPollId === poll._id);
  const cart = await getOrCreateCart(db, sessionId);
  if (alreadyImported(cart)) return cart;
  const { cart: draft } = applyCartOperations(cart, [recipeFromVotes(poll)]);
  const calculation = await pipeline.calculate(draft);
  try {
    return await saveCart(db, sessionId, cart.revision, { ...mutableFields(draft), calculation });
  } catch (error) {
    if (error instanceof ConflictError) {
      const latest = await getOrCreateCart(db, sessionId);
      if (alreadyImported(latest)) return latest;
    }
    throw error;
  }
}
