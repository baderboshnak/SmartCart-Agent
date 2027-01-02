import type { Messages } from './messages';
import { PRODUCTION_STORES } from '@/lib/catalog/production-stores';
import { RETAILER_LABELS, type RetailerLabelKey } from '@/lib/catalog/retailer-labels';
import { escapeRegex } from '@/lib/shared/escape-regex';

const retailerByLabel = new Map<string, RetailerLabelKey>(
  Object.entries(RETAILER_LABELS).map(([retailer, label]) => [label, retailer as RetailerLabelKey])
);

/** "Rami Levy · store 039" as the shopper sees it: the chain alone, since its branch number means nothing to them. */
export function localizedStore(t: Messages, name: string): string {
  return name.split(' + ').map(segment => {
    const label = segment.split(' · store ')[0]!;
    const retailer = retailerByLabel.get(label);
    return retailer ? t.retailerNames[retailer] : label;
  }).join(' + ');
}

const BRANCH_WORD = '(?:[Ss]tore|[Bb]ranch|[בל]?סניף|فرع|филиал|магазин)';

/**
 * Store names inside an answer, as this language writes them and without the branch number.
 * Gemini sees "Rami Levy · store 039" and often copies it or rewords it as "רמי לוי (סניף 039)".
 */
export function withLocalizedStores(t: Messages, text: string): string {
  return PRODUCTION_STORES.reduce((answer, storeKey) => {
    const [retailer, , , storeId] = storeKey.split(':');
    const label = RETAILER_LABELS[retailer as RetailerLabelKey];
    const name = t.retailerNames[retailer as RetailerLabelKey];
    const branch = String.raw`${BRANCH_WORD} *#? *0*${Number(storeId)}(?!\d)`;
    // Hebrew and Arabic attach prefixes to the name ("ברמי לוי"), so only the English label must stand alone.
    const mention = new RegExp(String.raw`(?:(?<![\p{L}\p{N}])${escapeRegex(label)}(?![\p{L}\p{N}])|${escapeRegex(name)})(\**)(?: *\( *${branch} *\)| *[·,–-]? *${branch}| · store \d+)?`, 'gu');
    return answer.replace(mention, (_mention, bold: string) => name + bold);
  }, text);
}

/** Whether a counted word after this number is written in the plural. In Arabic only 2 to 10 take it. */
function isMany(lang: Messages['lang'], amount: number): boolean {
  return lang === 'ar' ? ['two', 'few'].includes(new Intl.PluralRules('ar').select(amount)) : amount !== 1;
}

export function localizedQuantity(t: Messages, label: string): string {
  if (label === 'one package') return t.onePackage;
  return label.replace(/([\d.]+) (units?|bottle|can|carton|loaf|bag|roll|capsule|pack|packages?)$/u, (_match, amount: string, unit: string) => {
    const one = unit.replace(/^pack$|^packages$/u, 'package').replace(/^units$/u, 'unit') as keyof Messages['unitsMany'];
    return `${amount} ${isMany(t.lang, Number(amount)) ? t.unitsMany[one] : t.units[one]}`;
  }).replace(/\b(l|ml|kg|g|m)$/u, unit => t.units[unit as keyof Messages['units']]);
}

export function localizedStoreNote(t: Messages, note: string): string {
  if (t.lang === 'en') return note;
  return note.includes('shopping budget') ? t.budgetExceeded : t.verificationFailed;
}

export function localizedError(t: Messages, error: unknown, fallback = t.genericError): string {
  const value = error as { code?: string; message?: string } | null;
  switch (value?.code) {
    case 'KESHET_HANDOFF_UNAVAILABLE':
    case 'BASKET_LINK_UNAVAILABLE': return t.basketLinkError;
    case 'CHECKOUT_STOCK_UNCONFIRMED': return t.checkoutStockUnconfirmed;
    case 'USE_WIZSTORE_CHECKOUT': return t.checkoutUseWizStore;
    case 'CART_CONFLICT': return t.conflict;
    case 'STORE_NOT_LOGGED_IN': return t.retailerExpired;
    case 'STORE_LOGIN_FAILED': return t.lang === 'en' ? value.message || t.retailerLoginError : t.retailerLoginError;
    case 'STORE_LOGIN_UNAVAILABLE': return t.retailerLoginUnavailable;
    case 'STORE_ACCESS_DENIED': return t.retailerAccessDenied;
    case 'STORE_TRANSFER_FAILED': return t.retailerTransferError;
    case 'STORE_BUSY':
    case 'RATE_LIMITED': return t.retailerBusy;
    case 'CHECKOUT_DISABLED': return t.checkoutUnavailable;
    default: return t.lang === 'en' && value?.message ? value.message : fallback;
  }
}
