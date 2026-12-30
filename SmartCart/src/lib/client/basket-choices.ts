import type { CartView } from '@/lib/client/api';
import { priceDifference } from '@/lib/client/format';

type Choices = NonNullable<CartView['basketChoices']>;

/**
 * The cheapest basket and the one that follows the customer's preferences, when there is
 * something to choose: without preferences, or when the cheapest basket already meets
 * them, both are the same basket.
 */
export function basketsToCompare(cart: {
  items: ReadonlyArray<{ preferences: readonly string[] }>;
  basketChoices: Choices | null;
}): Choices | null {
  const choices = cart.basketChoices;
  if (!choices || !cart.items.some(item => item.preferences.length)) return null;
  const { cheapest, 'preferences-first': preferred } = choices;
  const same = cheapest && preferred
    ? cheapest.storeName === preferred.storeName && priceDifference(cheapest.totalPriceIls, preferred.totalPriceIls) === 0
    : cheapest === null && preferred === null;
  return same ? null : choices;
}

/** How much more the basket with the customer's preferences costs; 0 when that is not known. */
export function preferencesExtraIls(choices: Choices): number {
  const { cheapest, 'preferences-first': preferred } = choices;
  return cheapest && preferred ? Math.max(0, priceDifference(preferred.totalPriceIls, cheapest.totalPriceIls)) : 0;
}
