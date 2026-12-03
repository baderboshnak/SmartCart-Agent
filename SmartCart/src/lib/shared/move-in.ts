import type { Language } from '@/lib/i18n/language';

export const MOVE_IN_SUPPLIES = ['trashBags', 'sponge', 'dishLiquid', 'dishwasherTabs', 'laundryDetergent', 'allPurposeCleaner', 'paperTowels', 'toiletPaper', 'handSoap'] as const;
export type MoveInSupply = (typeof MOVE_IN_SUPPLIES)[number];

export interface MoveInState {
  language: Language;
  owned: MoveInSupply[];
  dishwasher?: boolean;
  washingMachine?: boolean;
}
