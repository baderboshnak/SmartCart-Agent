import type { Db } from 'mongodb';
import type { BasketResult, SplitBasket } from '@engine/smartcart-basket-optimizer.mjs';
import { findProductsByIds } from '@/lib/db/products.repository';
import { BASKET_CHOICE_MODES, type BasketChoiceMode, type Budget, type Cart, type CartCalculation } from '@/lib/shared/types';
import { buildEnginePlan, type EnginePlan } from '@/lib/shopping/engine-items';
import { isCalculationFresh } from '@/lib/shopping/optimizer';
import { productIdsIn, verifyBasketResult, verifySplitChoice } from '@/lib/shopping/validation';

/** After this long, changing the mode compares the stores again, which also checks prices and stock again. */
const REUSE_COMPARISON_MS = 15 * 60_000;

/** The basket split between stores in each mode; null where one store is best for the whole list. */
export type SplitsByMode = Record<BasketChoiceMode, SplitBasket | null>;

const otherMode = (mode: BasketChoiceMode): BasketChoiceMode => mode === 'cheapest' ? 'preferences-first' : 'cheapest';
const contents = (split: SplitBasket | null) => JSON.stringify(split && { ...split, mode: null });

/** The part of a calculation that follows from the mode, with every product and price checked against the catalog. */
export async function checkedForMode(db: Db, mode: BasketChoiceMode, result: BasketResult, splits: SplitsByMode, plan: EnginePlan, budget: Budget | null):
  Promise<Pick<CartCalculation, 'status' | 'mode' | 'result' | 'split' | 'otherSplit' | 'splitChoices' | 'verification'>> {
  const split = splits[mode];
  const other = splits[otherMode(mode)];
  const products = await findProductsByIds(db, productIdsIn(result, split, other));
  const verification = verifyBasketResult({ result, split, items: plan.items, products, mode, budget });
  const canOrder = (basket: SplitBasket | null) => Boolean(basket?.complete && !basket.overBudget);
  let splitChoices: CartCalculation['splitChoices'];
  if (verification.passed && canOrder(split)) {
    splitChoices = { cheapest: null, 'preferences-first': null };
    for (const choice of BASKET_CHOICE_MODES) {
      const basket = splits[choice];
      if (!basket || !canOrder(basket)) continue;
      if (basket === split || verifySplitChoice(basket, plan.items, products, budget)) {
        splitChoices[choice] = { totalPriceIls: basket.totalPriceIls, storeKeys: basket.stores.map(store => store.storeKey) };
      }
    }
  }
  return {
    status: !verification.passed ? 'VERIFICATION_FAILED' : result.recommendedBasket ? 'COMPLETE' : 'NO_COMPLETE_BASKET',
    mode,
    result,
    split,
    otherSplit: split && contents(split) === contents(other) ? 'same' : other,
    ...(splitChoices ? { splitChoices } : {}),
    verification
  };
}

/**
 * The prices for `next`, which is `cart` with only its mode changed. The saved comparison already holds
 * the best basket for both modes, so nothing is searched, matched or compared again; the baskets are
 * checked against the current catalog prices. Null when the stores must be compared again.
 */
export async function calculationForMode(db: Db, cart: Cart, next: Cart): Promise<CartCalculation | null> {
  const saved = cart.calculation;
  if (!saved || saved.otherSplit === undefined || !saved.verification.passed || !isCalculationFresh(cart) ||
      Date.now() - new Date(saved.calculatedAt).getTime() > REUSE_COMPARISON_MS) return null;
  const split = saved.split ?? null;
  const other = otherMode(saved.mode);
  const splits = {
    [saved.mode]: split,
    [other]: saved.otherSplit === 'same' ? split && { ...split, mode: other } : saved.otherSplit
  } as SplitsByMode;
  const result: BasketResult = {
    ...saved.result,
    settings: { ...saved.result.settings, mode: next.mode },
    recommendedBasket: next.mode === 'cheapest' ? saved.result.cheapestCompleteBasket : saved.result.preferencesFirstBasket
  };
  const checked = await checkedForMode(db, next.mode, result, splits, buildEnginePlan(next).plan, next.budget);
  if (!checked.verification.passed) return null;
  const { splitChoices: _previousChoices, ...unchanged } = saved;
  return { ...unchanged, ...checked, itemsVersion: next.itemsVersion };
}
