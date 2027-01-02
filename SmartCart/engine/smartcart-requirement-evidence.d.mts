import type { ConstraintKind } from './engine-types.mjs';

export function productIdentityConflict(item: unknown, product: unknown): string | null;

export function isKnownBrand(value: unknown): boolean;
export function corroborateSizeRequirement(
  requirement: string,
  product: unknown,
  item: unknown
): { result: 'MET' | 'CONTRADICTED' | 'UNKNOWN'; evidence: string; evidenceSource: string } | null;
export function manufacturerName(product: unknown): string;
/** What the product's size, name or maker says about one requirement or preference. */
export function constraintProof(
  value: string,
  product: unknown,
  item: unknown,
  declaredKind?: ConstraintKind
): { kind: ConstraintKind; result: 'MET' | 'CONTRADICTED' | 'UNKNOWN'; evidence: string; evidenceSource: string; conflict?: boolean };
export function corroborateRequirement(
  value: string,
  product: unknown,
  kind?: ConstraintKind
): { result: 'MET' | 'CONTRADICTED' | 'UNKNOWN'; evidence: string; evidenceSource: string; conflict?: boolean };
