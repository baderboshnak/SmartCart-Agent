import type { CatalogRecord, PackDeal } from './engine-types.mjs';

/** The price of one pack (or kilogram) today, and what a running sale changes. */
export type UnitPricing = Pick<CatalogRecord['pricing'], 'listedPriceIls' | 'regularPriceIls' | 'saleLimit'>;

export interface PacksPrice {
  /** What the packs cost today. */
  cents: number;
  /** What they would cost without any sale. */
  regularCents: number;
  /** The deal for several packs that the price uses, and how many times. */
  deal: PackDeal | null;
  uses: number;
}

export function packsPrice(pricing: UnitPricing, deals: readonly PackDeal[] | undefined, count: number): PacksPrice;

export function weighedPrice(pricing: UnitPricing, referenceTicks: number, ticks: number): Pick<PacksPrice, 'cents' | 'regularCents'>;
