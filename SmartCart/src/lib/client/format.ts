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

/** "1 item" / "3 items". */
export function count(amount: number, singular: string, plural: string): string {
  return `${amount} ${amount === 1 ? singular : plural}`;
}

/** Catalog snapshot days such as ["2026-11-16", "2026-11-17"] as "16 Nov 2026 and 17 Nov 2026". */
export function formatSnapshotDates(dates: string[], language: Language = 'en'): string {
  const day = new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : language, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const readable = dates
    .map(date => new Date(`${date}T00:00:00Z`))
    .filter(date => !Number.isNaN(date.getTime()))
    .map(date => day.format(date));
  return new Intl.ListFormat(language).format(readable);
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
