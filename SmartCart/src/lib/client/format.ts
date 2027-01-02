import { israelTime } from '@/lib/catalog/store-deals';
import { LANGUAGES, type Language } from '@/lib/i18n/language';

const ils = new Map(LANGUAGES.map(language => [language, new Intl.NumberFormat(language === 'en' ? 'en-IL' : language, {
  style: 'currency', currency: 'ILS', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2
})]));

export function formatIls(value: number | null | undefined, language: Language = 'en'): string {
  return typeof value === 'number' && Number.isFinite(value) ? ils.get(language)!.format(value) : '—';
}

const extraIls = new Map(LANGUAGES.map(language => [language, new Intl.NumberFormat(language === 'en' ? 'en-IL' : language, {
  style: 'currency', currency: 'ILS', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'always'
})]));

/** An added cost, "+₪1.58", with the sign where the language writes it. */
export function formatExtraIls(value: number, language: Language = 'en'): string {
  return extraIls.get(language)!.format(value);
}

export function ilsParts(value: number, language: Language): Intl.NumberFormatPart[] {
  return ils.get(language)!.formatToParts(value);
}

export function formatDuration(milliseconds: number | undefined, ms = 'ms', seconds = 's'): string {
  if (milliseconds === undefined) return '';
  return milliseconds < 1000 ? `${milliseconds} ${ms}` : `${(milliseconds / 1000).toFixed(1)} ${seconds}`;
}

/** Replace {name} placeholders in a UI string. */
export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (match, key: string) => (key in values ? String(values[key]) : match));
}

/** "Victory and Tiv Taam", as the language writes a list. */
export function listOf(names: readonly string[], language: Language = 'en'): string {
  return new Intl.ListFormat(language).format(names);
}

/** "1 item" / "3 items". */
export function count(amount: number, singular: string, plural: string): string {
  return `${amount} ${amount === 1 ? singular : plural}`;
}

/** The day of a time such as "2026-12-31T23:59:00", without its clock. */
const dayOf = (time: string) => new Date(`${time.slice(0, 10)}T00:00:00Z`);
/** From one such time to another, in calendar days. */
const daysBetween = (from: string, to: string) => (dayOf(to).getTime() - dayOf(from).getTime()) / 86_400_000;

/** "31 Dec" */
function formatDay(time: string, language: Language): string {
  return new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : language, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(dayOf(time));
}

/** "today, 14:20" or "31 Dec" for a time on the clock in Israel, and whether that was before yesterday. */
export function priceAge(time: string, language: Language = 'en', now = new Date()): { label: string; old: boolean } {
  const days = Math.max(0, daysBetween(time, israelTime(now)));
  return days > 1 ? { label: formatDay(time, language), old: true }
    : { label: `${new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(0 - days, 'day')}, ${time.slice(11, 16)}`, old: false };
}

/** The last day of a sale, when it ends within two months. */
export function saleEnd(endsAt: string | undefined, language: Language = 'en', now = new Date()): string | null {
  return endsAt && daysBetween(israelTime(now), endsAt) <= 60 ? formatDay(endsAt, language) : null;
}

/** "2000 ml" -> "2 l", "+1500 g" -> "+1.5 kg"; other labels are unchanged. */
export function friendlyAmount(label: string): string {
  const match = /^([+]?)(\d+(?:\.\d+)?) (ml|g)$/u.exec(label.trim());
  if (!match) return label;
  const [, sign, amount, unit] = match;
  const value = Number(amount);
  if (value < 1000) return label;
  const converted = Math.round((value / 1000) * 1000) / 1000;
  return `${sign}${converted} ${unit === 'ml' ? 'l' : 'kg'}`;
}

/** Rounded difference in shekels, safe from floating-point noise. */
export function priceDifference(a: number, b: number): number {
  return Math.round((a - b) * 100) / 100;
}
