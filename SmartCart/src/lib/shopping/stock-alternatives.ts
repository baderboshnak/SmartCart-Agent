import type { Db } from 'mongodb';
import { supplierProducts, type SupplierProduct } from '@/lib/catalog/supplier-products';
import type { Cart } from '@/lib/shared/types';
import { isCalculationFresh, shownBaskets } from '@/lib/shopping/optimizer';
import { itemSubstitutes } from '@/lib/shopping/substitutions';

type Need = { itemId: string; product: string; storeKey: string; reason: 'outOfStock' | 'noCatalogMatch' };

export async function stockAlternatives(db: Db, cart: Cart, lookup = supplierProducts) {
  const calculation = cart.calculation;
  if (!calculation || !calculation.verification.passed || !isCalculationFresh(cart)) return { checked: false, needs: [], unconfirmed: true };
  const { parts } = shownBaskets(cart);
  const lines = parts.flatMap(part => part.items.map(line => ({
    part, line, itemId: calculation.itemIds[line.itemIndex]
  })));
  const selectedOffers = [...new Set(lines.flatMap(({ line }) => line.products.map(product => product.productId)))];
  const checkedOffers: Record<string, SupplierProduct> = selectedOffers.length ? await lookup(db, selectedOffers) : {};
  const needs: Need[] = [];
  for (const { part, line, itemId } of lines) {
    if (itemId && line.products.some(product => checkedOffers[product.productId]?.offer?.stock === 'outOfStock')) {
      needs.push({ itemId, product: line.item, storeKey: part.storeKey, reason: 'outOfStock' });
    }
  }
  if (!parts.length) {
    const unavailable = calculation.result.excludedStores.filter(store => store.missingItems.length);
    const store = unavailable.find(store => store.storeKey === cart.selectedStoreKey)
      ?? [...unavailable].sort((left, right) => left.missingItems.length - right.missingItems.length)[0];
    for (const line of store?.missingItems ?? []) {
      const itemId = calculation.itemIds[line.itemIndex];
      if (itemId) needs.push({ itemId, product: line.product, storeKey: store!.storeKey, reason: 'noCatalogMatch' });
    }
  }
  const options = await Promise.all(needs.slice(0, 6).map(async need => {
    const list = await itemSubstitutes(db, cart, { itemId: need.itemId, storeKey: need.storeKey });
    const shortlisted = list.substitutes.filter(option => !option.current && option.unmetRequirements.length === 0).slice(0, 4);
    return { ...need, shortlisted };
  }));
  const candidates = [...new Set(options.flatMap(line => line.shortlisted.map(option => option.id)))];
  const offers = candidates.length ? await lookup(db, candidates) : {};
  return {
    checked: true,
    unconfirmed: selectedOffers.some(id => !checkedOffers[id]?.offer?.stock || checkedOffers[id]?.offer?.stock === 'unknown'),
    needs: options.map(({ shortlisted, ...need }) => ({
      ...need,
      alternatives: shortlisted.flatMap(option => {
        const online = offers[option.id]?.offer;
        if (online?.stock === 'outOfStock' || need.reason === 'outOfStock' && online?.stock !== 'inStock') return [];
        return [{ ...option, onlineStock: online?.stock ?? 'unknown', websiteUrl: offers[option.id]?.url }];
      }).sort((left, right) => Number(right.onlineStock === 'inStock') - Number(left.onlineStock === 'inStock')).slice(0, 3)
    })),
    additionalChecks: Math.max(0, needs.length - 6)
  };
}
