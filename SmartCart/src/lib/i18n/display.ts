import { fill } from '@/lib/client/format';
import type { Messages } from './messages';

export function localizedStore(t: Messages, name: string): string {
  return name.split(' + ').map(segment => {
    const parts = /^(Shufersal|Rami Levy|Keshet Teamim)(?: · store (.+))?$/u.exec(segment);
    if (!parts) return segment;
    const retailer = parts[1] === 'Shufersal' ? 'shufersal' : parts[1] === 'Rami Levy' ? 'rami_levy' : 'keshet_teamim';
    const store = t.retailerNames[retailer];
    return parts[2] ? fill(t.storeBranch, { store, branch: parts[2] }) : store;
  }).join(' + ');
}

export function localizedQuantity(t: Messages, label: string): string {
  if (label === 'one package') return t.onePackage;
  return label.replace(/\b(l|ml|kg|g|unit|units|bottle|can|loaf|bag|roll|capsule|pack|package|packages)$/u,
    unit => t.units[unit as keyof Messages['units']]);
}

export function localizedStoreNote(t: Messages, note: string): string {
  if (t.lang === 'en') return note;
  return note.includes('shopping budget') ? t.budgetExceeded : t.verificationFailed;
}

export function localizedError(t: Messages, error: unknown, fallback = t.genericError): string {
  const value = error as { code?: string; message?: string } | null;
  switch (value?.code) {
    case 'KESHET_HANDOFF_UNAVAILABLE': return t.keshetHandoffError;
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
