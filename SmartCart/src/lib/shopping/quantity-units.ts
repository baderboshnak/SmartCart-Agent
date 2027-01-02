import type { BasketItemLine, BasketProductLine } from '@engine/smartcart-basket-optimizer.mjs';
import { containerType, interpretPackage, normalizeAmount, normalizeRequestedQuantity, parseUnit } from '@engine/smartcart-package.mjs';
import { isLooseProduce, typicalUnitGrams } from '@engine/smartcart-produce-weights.mjs';
import { QUANTITY_UNITS, type CartItem, type Quantity, type QuantityUnit } from '@/lib/shared/types';

type QuantityItem = Pick<CartItem, 'product' | 'quantity'> & Partial<Pick<CartItem, 'searchTerms'>>;

const weightUnits = ['kg', 'g'] as const;
const volumeUnits = ['l', 'ml'] as const;
const packageUnits = ['unspecified', 'pack'] as const;

export type EditedQuantity = Quantity & { unit: QuantityUnit };

export function formatQuantity(quantity: Quantity): string {
  if (quantity.unit === 'unspecified') return 'one package';
  const unit = quantity.unit === 'units' ? (quantity.amount === 1 && quantity.maxAmount === undefined ? 'unit' : 'units') : quantity.unit;
  return quantity.maxAmount !== undefined ? `${quantity.amount}–${quantity.maxAmount} ${unit}` : `${quantity.amount} ${unit}`;
}

export function parseQuantityEdit(minimum: string, maximum: string, unit: QuantityUnit): EditedQuantity | null {
  if (unit === 'unspecified') return { amount: 0, unit };
  const amount = Number(minimum);
  const maxAmount = maximum.trim() ? Number(maximum) : undefined;
  if (unit === 'pack' && (!Number.isSafeInteger(amount) || (maxAmount !== undefined && !Number.isSafeInteger(maxAmount)))) return null;
  const quantity = { amount, unit, ...(maxAmount !== undefined && { maxAmount }) };
  return normalizeRequestedQuantity(quantity) ? quantity : null;
}

export function editableQuantityUnit(unit: string): QuantityUnit | undefined {
  const measure = parseUnit(unit);
  const normalized = containerType(unit) ??
    (measure?.factor === 1000 ? (measure.base === 'g' ? 'kg' : 'l') : measure?.base ?? unit);
  return QUANTITY_UNITS.find(option => option === normalized);
}

/** How much of the requested unit one package holds. Undefined when the line is weighed or mixes products. */
export function packageStepOf(line: Pick<BasketItemLine, 'requestedQuantity' | 'purchasedQuantity' | 'packageCount' | 'products'>): number | undefined {
  const [product, another] = line.products;
  const one = normalizeAmount(1, line.requestedQuantity.unit);
  if (!product || another || product.package.isWeighted || !line.packageCount || line.purchasedQuantity.unit !== one?.base) return undefined;
  return line.purchasedQuantity.amount / line.packageCount / one.amountBase;
}

/** What − and + change when there is no package to count: everything not listed goes by one. */
const NATURAL_STEPS: Partial<Record<QuantityUnit, number>> = { kg: 0.5, g: 100, ml: 250 };

/**
 * The amounts that − and + lead to: one package less or more than the store basket has, so each press
 * changes what is bought. `less` is null when nothing would be left.
 */
export function quantitySteps(quantity: Quantity, packageStep?: number): { less: EditedQuantity | null; more: EditedQuantity } | null {
  if (quantity.unit === 'unspecified') return { less: null, more: { amount: 2, unit: 'pack' } };
  const unit = editableQuantityUnit(quantity.unit);
  const one = unit && normalizeAmount(1, unit);
  const amount = normalizeAmount(quantity.amount, quantity.unit);
  if (!unit || !one || !amount) return null;
  const step = packageStep ?? NATURAL_STEPS[unit] ?? 1;
  const steps = amount.amountBase / one.amountBase / step;
  const full = Math.ceil(steps - 1e-6);
  const at = (count: number): EditedQuantity => ({ amount: Math.round(count * step * 1000) / 1000, unit });
  return { less: full > 1 ? at(full - 1) : null, more: at((packageStep ? full : Math.floor(steps + 1e-6)) + 1) };
}

function unmatchedUnits(item: QuantityItem): QuantityUnit[] {
  const base = parseUnit(item.quantity.unit)?.base;
  if (base === 'ml') return [...volumeUnits, ...packageUnits];
  if (isLooseProduce(item)) {
    return typicalUnitGrams(item) ? [...weightUnits, 'units', ...packageUnits] : [...weightUnits, ...packageUnits];
  }
  if (base === 'g') return [...weightUnits, ...packageUnits];
  if (base === 'units' && item.quantity.unit !== 'pack') return ['units', ...packageUnits];
  return [...volumeUnits, ...weightUnits, 'units', ...packageUnits];
}

function matchedUnits(item: QuantityItem, product: BasketProductLine): Set<QuantityUnit> {
  if (product.package.isWeighted) {
    const base = parseUnit(product.package.unit)?.base;
    if (base === 'ml') return new Set(volumeUnits);
    return new Set(typicalUnitGrams(item) ? [...weightUnits, 'units'] : weightUnits);
  }

  const offer = { name: product.productName, package: product.originalPackage ?? product.package };
  const plain = interpretPackage(offer, { ...item, quantity: { amount: 0, unit: 'unspecified' } }, null);
  const supports = (unit: QuantityUnit) => interpretPackage(offer, { ...item, quantity: { amount: 1, unit } },
    normalizeAmount(1, unit)).packageAmount !== null;
  const units = new Set<QuantityUnit>([
    ...packageUnits,
    ...(supports('g') ? weightUnits : []),
    ...(supports('ml') ? volumeUnits : []),
    ...(plain.packageAmount?.family === 'count' ? ['units' as const] : [])
  ]);

  const containers = new Set([
    containerType(offer.package.unit),
    ...plain.packageInterpretation.evidence.map(entry => entry.container)
  ]);
  for (const unit of QUANTITY_UNITS) {
    if (unit !== 'pack' && containers.has(unit) && supports(unit)) units.add(unit);
  }
  return units;
}

/** Offer units supported by the current products while keeping the shopper's existing choice editable. */
export function quantityEditorUnits(item: QuantityItem, products: readonly BasketProductLine[] = []): QuantityUnit[] {
  const current = editableQuantityUnit(item.quantity.unit);
  if (!products.length) {
    const options = unmatchedUnits(item);
    return QUANTITY_UNITS.filter(unit => unit === current || options.includes(unit));
  }
  const supportedByProduct = products.map(product => matchedUnits(item, product));
  return QUANTITY_UNITS.filter(unit => unit === current || supportedByProduct.every(options => options.has(unit)));
}
