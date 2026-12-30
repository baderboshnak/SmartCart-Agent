export const REQUEST_UNITS: string[];

export interface ShoppingDetail {
  kind: 'QUALIFIER' | 'EXCLUSIVE' | 'PREFERENCE_CUE' | 'NUMBER';
  text: string;
}

/** The shop unit a unit word means ("jar" is a pack), or null when it is not one. */
export function requestUnit(label: string): string | null;
export function shoppingDetailsIn(text: string): ShoppingDetail[];
export function requiredQualifiersIn(text: string): string[];
export function assertGroceryRequest(request: string): void;
export function assertProductPhrase(item: unknown, index: number): void;
export function assertRequestedQuantity(item: unknown, index: number): void;
export function validateRequestEvidence(request: string, items: unknown[]): unknown[];
export function assertShoppingPlanCoverage(plan: unknown): unknown;
