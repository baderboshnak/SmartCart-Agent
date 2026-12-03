import type { Language } from '@/lib/i18n/language';

export const TOPPING_POLL_TOKEN = /^[a-zA-Z0-9_-]{32}$/u;

export interface ToppingPollView {
  title: string;
  language: Language;
  toppings: Array<{ id: string; name: string; votes: number }>;
  voters: number;
  closed: boolean;
  isHost: boolean;
  choice: string | null;
}
