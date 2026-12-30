import type { PackageInterpretation, SellablePackage } from './engine-types.mjs';

export interface NormalizedAmount {
  family: 'mass' | 'volume' | 'length' | 'count';
  base: 'g' | 'ml' | 'm' | 'units';
  amountBase: number;
}

export const CONTAINER_UNITS: readonly string[];
export function parseUnit(value: unknown): { family: string; factor: number; base: string; aliases: string[] } | null;
export function containerType(value: unknown): string | undefined;
export function normalizeAmount(amount: unknown, unit: unknown): NormalizedAmount | null;
export function normalizeRequestedQuantity(quantity: unknown): (NormalizedAmount & { maxAmountBase: number | null }) | null;
/** A requested count that means a number of sale packages: "2 packs", or "3 units" of liter or gram packages. */
export function countsPackages(requestedUnit: unknown, packageAmount: NormalizedAmount | null | undefined, isWeighted: unknown): boolean;
/** The same question for one product, read with no requested amount; a multipack counts its pieces. */
export function buysSalePackages(requestedUnit: unknown, plain: {
  packageInterpretation: PackageInterpretation; packageAmount: NormalizedAmount | null;
}, isWeighted: unknown): boolean;
/** Whether the product's name or listed unit says it comes in this container. */
export function documentsContainer(product: unknown, container: string | undefined): boolean;
export function interpretPackage(product: unknown, item: unknown, requested: unknown): {
  originalPackage: Record<string, unknown> | null;
  packageInterpretation: PackageInterpretation;
  packageAmount: NormalizedAmount | null;
  package: SellablePackage | null;
};
