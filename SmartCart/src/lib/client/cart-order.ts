/**
 * The newest additions on top. Lines added by one request keep their own order
 * (a recipe's ingredients stay in recipe order).
 */
export function newestFirst<T extends { addedAt: number }>(items: readonly T[]): T[] {
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => b.item.addedAt - a.item.addedAt || a.index - b.index)
    .map(({ item }) => item);
}
