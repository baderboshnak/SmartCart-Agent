import { fill } from '@/lib/client/format';
import type { Messages } from './messages';
import { RETAILER_LABELS, type RetailerLabelKey } from '@/lib/catalog/retailer-labels';

const retailerByLabel = new Map<string, RetailerLabelKey>(
  Object.entries(RETAILER_LABELS).map(([retailer, label]) => [label, retailer as RetailerLabelKey])
);

export function localizedStore(t: Messages, name: string): string {
  return name.split(' + ').map(segment => {
    const [label, branch] = segment.split(' · store ');
    const retailer = retailerByLabel.get(label ?? '');
    if (!retailer) return segment;
    const store = t.retailerNames[retailer];
    return branch ? fill(t.storeBranch, { store, branch }) : store;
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
