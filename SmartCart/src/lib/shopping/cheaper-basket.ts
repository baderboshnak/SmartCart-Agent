import { createHash } from 'node:crypto';
import { normalizeAmount } from '@engine/smartcart-package.mjs';
import type { Basket, BasketItemLine, BasketProductLine } from '@engine/smartcart-basket-optimizer.mjs';
import type { Budget, Cart, CartCalculation } from '@/lib/shared/types';
import { selectBasket } from '@/lib/shopping/optimizer';

export const cents = (amount: number) => Math.round(amount * 100);

export function fitsBudget(total: number, budget: Budget | null): boolean {
  if (!budget) return true;
  return cents(total) <= cents(budget.amountIls) - Number(budget.exclusive);
}

export function comparableUnitPrice(price: number, quantity: number, unit: string) {
  const amount = normalizeAmount(quantity, unit);
  if (amount?.base === 'g' || amount?.base === 'ml') {
    return { price: price * 1000 / amount.amountBase, basis: amount.base === 'g' ? 'kg' as const : 'l' as const };
  }
  if (amount?.base === 'units') return { price: price / amount.amountBase, basis: 'unit' as const };
  return { price, basis: 'pack' as const };
}

export interface CheaperBasket {
  before: Basket;
  after: Basket;
  changes: Array<{ before: BasketItemLine; after: BasketItemLine }>;
  savingsIls: number;
  offerKey: string;
}

const lineKey = (line: BasketItemLine) => line.choiceGroup ? `choice:${line.choiceGroup}` : `item:${line.itemIndex}`;
const productsKey = (products: BasketProductLine[]) => JSON.stringify(products.map(product => [product.productId, product.packageCount, product.linePriceIls]).sort());

/** Both options come from the verified semantic matches for the same requests. */
export function compareCheaperBasket(cart: Cart, calculation: CartCalculation, budgetPlan: boolean): CheaperBasket | null {
  if (!calculation.verification.passed) return null;
  const priced = { ...cart, calculation };
  const shown = selectBasket(priced).basket;
  if (!shown) return null;
  const store = calculation.result.storeComparisons.find(entry => entry.storeKey === shown.storeKey);
  if (!store) return null;
  const before = budgetPlan && !fitsBudget(store.preferencesFirst.totalPriceIls, cart.budget)
    ? store.preferencesFirst : shown;
  const after = cart.selectedStoreKey ? store.cheapest : calculation.result.cheapestCompleteBasket ?? store.cheapest;
  const savingsIls = (cents(before.totalPriceIls) - cents(after.totalPriceIls)) / 100;
  if (savingsIls <= 0) return null;
  const previous = new Map(before.items.map(line => [lineKey(line), line]));
  const changes = after.items.flatMap(line => {
    const current = previous.get(lineKey(line));
    return current && productsKey(current.products) !== productsKey(line.products) ? [{ before: current, after: line }] : [];
  });
  if (!changes.length) return null;
  const offerKey = createHash('sha256').update(JSON.stringify([after.storeKey, before.totalPriceIls, after.totalPriceIls,
    changes.map(change => [productsKey(change.before.products), productsKey(change.after.products)])])).digest('hex');
  return { before, after, changes, savingsIls, offerKey };
}

export function sameBasketOffer(left: Basket, right: Basket): boolean {
  return left.storeKey === right.storeKey && cents(left.totalPriceIls) === cents(right.totalPriceIls) &&
    JSON.stringify(left.items.map(line => [lineKey(line), productsKey(line.products)]).sort()) ===
    JSON.stringify(right.items.map(line => [lineKey(line), productsKey(line.products)]).sort());
}
