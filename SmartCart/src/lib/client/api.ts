import type { AgentEvent } from '@/lib/agent/events';
import type { Language } from '@/lib/i18n/language';
import type { MealPhoto } from '@/lib/shared/meal-photo';
import type { ChatAttachment, QuestionForm } from '@/lib/shared/types';
import type { ToppingPollView } from '@/lib/shared/topping-poll';
import type { UiCartOperation } from '@/lib/shopping/cart-service';
import type { CartView } from '@/lib/shopping/cart-view';
import type { StoreSubstitute, SubstituteList } from '@/lib/shopping/substitutions';
import type { SupplierProduct } from '@/lib/catalog/supplier-products';
import type { DeliveryFee } from '@/lib/catalog/delivery-fees';
import type { CheckoutStatus, LoginResult, ProductLink, StoreRetailer, TransferResult } from '@/lib/checkout/types';
import type { WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';

export type { AgentEvent, CartView, CheckoutStatus, LoginResult, ProductLink, StoreRetailer, TransferResult, UiCartOperation };

export type { StoreSubstitute, SubstituteList, SupplierProduct };
export type CartEditHandler = (operation: UiCartOperation) => Promise<boolean>;

export interface ActivityStep {
  callId: string;
  tool: string;
  label: string;
  status: 'running' | 'ok' | 'error';
  message?: string;
  processed?: number;
  total?: number;
}

export interface ClientMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  kind: 'text' | 'clarification' | 'error';
  options?: string[];
  form?: QuestionForm;
  attachment?: ChatAttachment;
  via?: 'voice';
  hasPhoto?: boolean;
  createdAt: string;
}

export interface SessionPayload {
  session: { messages: ClientMessage[]; pendingClarification: { question: string; options: string[] } | null };
  cart: CartView;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...init.headers }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(response.status, data?.error?.code ?? 'ERROR', data?.error?.message ?? `Request failed (${response.status}).`);
  }
  return data as T;
}

/** Later edits wait for the one being saved, so it cannot take forever. */
const SAVE_TIMEOUT_MS = 30_000;

export const api = {
  toppingPoll: (token: string, guestId: string, signal?: AbortSignal) =>
    request<ToppingPollView>(`/api/group/${encodeURIComponent(token)}`, { headers: { 'x-smartcart-guest': guestId }, signal }),
  voteForTopping: (token: string, guestId: string, choice: string) =>
    request<ToppingPollView>(`/api/group/${encodeURIComponent(token)}`, { method: 'POST', body: JSON.stringify({ action: 'vote', guestId, choice }) }),
  importToppingPoll: (token: string) =>
    request<{ imported: true }>(`/api/group/${encodeURIComponent(token)}`, { method: 'POST', body: JSON.stringify({ action: 'import' }) }),
  transcribe: async (audio: Blob, context: string, language: Language): Promise<{ text: string; searchText: string }> => {
    const response = await fetch(`/api/voice/transcribe?${new URLSearchParams({ context, language })}`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': audio.type || 'audio/webm' }, body: audio
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(response.status, data?.error?.code ?? 'ERROR', data?.error?.message ?? `Request failed (${response.status}).`);
    return data as { text: string; searchText: string };
  },
  checkoutStatus: () => request<CheckoutStatus>('/api/checkout'),
  prepareBasketLink: (expectedRevision: number, storeKey: string, options: {
    reviewStockAtRetailer?: true; keep?: Array<{ productId: string; packageCount: number }>;
  } = {}) => request<WizStoreHandoff>('/api/checkout/basket-link', {
    method: 'POST', body: JSON.stringify({ expectedRevision, storeKey, ...options })
  }),
  storeLogin: (body: { retailer: StoreRetailer; username?: string; password?: string; code?: string }) =>
    request<LoginResult>('/api/checkout/login', { method: 'POST', body: JSON.stringify(body) }),
  storeLogout: (retailer: StoreRetailer) =>
    request<{ retailer: StoreRetailer; connected: false }>(`/api/checkout/login?retailer=${retailer}`, { method: 'DELETE' }),
  sendToStore: (expectedRevision: number, storeKey?: string, existing?: 'keep' | 'replace') => request<{ transfer: TransferResult }>('/api/checkout/transfer', {
    method: 'POST', body: JSON.stringify({ expectedRevision, ...(storeKey ? { storeKey } : {}), ...(existing ? { existing } : {}) })
  }),
  basketLinks: (storeKey?: string) => request<{ retailer: StoreRetailer; storeKey: string; links: ProductLink[]; cartUrl: string }>(
    `/api/checkout/links${storeKey ? `?${new URLSearchParams({ storeKey })}` : ''}`
  ),
  getSession: () => request<SessionPayload>('/api/sessions'),
  createSession: () => request<SessionPayload>('/api/sessions', { method: 'POST' }),
  getCart: () => request<{ cart: CartView }>('/api/cart', { signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) }),
  storeSubstitutes: (itemId: string, revision: number, options: { storeKey?: string; q?: string; onlineOnly?: boolean } = {}) =>
    request<SubstituteList>(`/api/cart/substitutes?${new URLSearchParams({
      itemId, revision: String(revision),
      ...(options.storeKey ? { storeKey: options.storeKey } : {}),
      ...(options.q ? { q: options.q } : {}),
      ...(options.onlineOnly ? { online: '1' } : {})
    })}`),
  supplierProducts: (ids: string[]) =>
    request<{ products: Record<string, SupplierProduct> }>(`/api/catalog/products?${new URLSearchParams({ ids: ids.join(',') })}`),
  deliveryFees: () => request<Record<StoreRetailer, DeliveryFee>>('/api/catalog/delivery'),
  recordPurchase: (storeKey: string, revision: number) =>
    request<{ saved: number }>('/api/cart/purchased', { method: 'POST', body: JSON.stringify({ storeKey, revision }) }),
  /** With `deferPrices` the answer comes as soon as the edit is saved, without new prices. */
  editCart: (expectedRevision: number, operation: UiCartOperation, { deferPrices, signal }: { deferPrices?: true; signal?: AbortSignal } = {}) =>
    request<{ cart: CartView; recalculationError: string | null }>('/api/cart', {
      method: 'PATCH',
      body: JSON.stringify({ expectedRevision, operation, deferPrices }),
      // The cart already shows the edit, so it is sent even when the customer closes the page right away.
      ...(deferPrices ? { keepalive: true, signal: AbortSignal.timeout(SAVE_TIMEOUT_MS) } : { signal })
    })
};

/** POST a message and read the agent's Server-Sent Events stream. */
export async function streamAgent(message: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal, via?: 'voice', language?: Language, voiceId?: string, photo?: MealPhoto, replyTo?: string): Promise<void> {
  const response = await fetch('/api/agent', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ message, via, language, photo, replyTo, ...(via === 'voice' && voiceId ? { voiceId } : {}) }),
    signal
  });
  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => ({}));
    throw new ApiError(response.status, data?.error?.code ?? 'ERROR', data?.error?.message ?? 'The agent request failed.');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    for (let boundary = buffer.indexOf('\n\n'); boundary !== -1; boundary = buffer.indexOf('\n\n')) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      try {
        onEvent(JSON.parse(data) as AgentEvent);
      } catch {
        // Ignore a malformed event rather than breaking the stream.
      }
    }
  }
}
