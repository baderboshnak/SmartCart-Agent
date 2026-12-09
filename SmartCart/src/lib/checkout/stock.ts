export function shufersalOnlineStock(html: string): 'inStock' | 'outOfStock' | 'unknown' {
  const tag = html.match(/<(?:meta|span|link)\b[^>]*\bitemprop\s*=\s*["']availability["'][^>]*>/iu)?.[0];
  const value = tag?.match(/\b(?:href|content)\s*=\s*["']([^"']+)["']/iu)?.[1]?.split('/').at(-1)?.toLowerCase();
  return value === 'instock' ? 'inStock' : value === 'outofstock' || value === 'soldout' ? 'outOfStock' : 'unknown';
}

export function ramiLevyOnlineStock(branches: unknown, store: number): 'inStock' | 'outOfStock' | 'unknown' {
  if (!Array.isArray(branches) || !branches.length || !branches.every(branch =>
    (typeof branch === 'number' || typeof branch === 'string' && /^\d+$/u.test(branch)) && Number.isInteger(Number(branch)))) {
    return 'unknown';
  }
  return branches.some(branch => Number(branch) === store) ? 'inStock' : 'outOfStock';
}
