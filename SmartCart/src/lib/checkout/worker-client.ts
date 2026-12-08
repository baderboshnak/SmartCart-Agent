import { randomUUID } from 'node:crypto';
import { logCheckoutFailure } from '@/lib/checkout/diagnostics';
import { STORE_RETAILERS, type StoreRetailer } from '@/lib/checkout/types';
import { readWorkerKey, workerSignature, type WorkerOperation } from '@/lib/checkout/worker-protocol';
import { AppError, ConfigurationError } from '@/lib/shared/errors';

export function checkoutWorkerConfigured(): boolean {
  return Boolean(process.env.SMARTCART_CHECKOUT_SERVICE_URL?.trim());
}

export function usesCheckoutWorker(): boolean {
  return checkoutWorkerConfigured() || process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
}

function workerUrl(path: string): URL {
  let base: URL;
  try {
    base = new URL(process.env.SMARTCART_CHECKOUT_SERVICE_URL?.trim() ?? '');
  } catch {
    throw new ConfigurationError('SMARTCART_CHECKOUT_SERVICE_URL is missing or invalid.');
  }
  const local = process.env.VERCEL !== '1' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(local && base.protocol === 'http:')) ||
    base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new ConfigurationError('SMARTCART_CHECKOUT_SERVICE_URL must be an HTTPS origin. Local development may use loopback HTTP.');
  }
  return new URL(path, base);
}

async function callWorker<T>(path: string, method: 'GET' | 'POST', body: string, options: {
  signal?: AbortSignal; timeoutMs: number; retryTransport?: boolean; keyName?: string;
}): Promise<T> {
  const url = workerUrl(path);
  const key = readWorkerKey(options.keyName);
  const id = randomUUID();
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let response: Response;
  for (let attempt = 1; ; attempt++) {
    const timestamp = String(Date.now());
    try {
      response = await fetch(url, {
        method, signal, redirect: 'error', cache: 'no-store',
        headers: {
          'X-SmartCart-Id': id, 'X-SmartCart-Time': timestamp,
          'X-SmartCart-Signature': workerSignature(key, timestamp, id, method, path, body),
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body } : {})
      });
      break;
    } catch (error) {
      logCheckoutFailure('checkout-worker.transport', error, { attempt, requestId: id });
      if (options.retryTransport && attempt === 1 && !signal.aborted && error instanceof TypeError) continue;
      throw new AppError(`The SmartCart checkout service is unavailable. Reference ${id}.`,
        { status: timeout.aborted ? 504 : 503, code: 'CHECKOUT_WORKER_UNAVAILABLE' });
    }
  }
  const result = await response.json().catch(() => null);
  if (response.ok && result && 'result' in result) return result.result as T;
  const error = result?.error;
  if (response.status >= 400 && response.status < 600 && error &&
      /^\w{1,80}$/u.test(error.code) && typeof error.message === 'string' && error.message.length <= 300) {
    if (response.status >= 500 || error.code === 'CHECKOUT_SIGNATURE_INVALID') {
      logCheckoutFailure('checkout-worker.response', undefined, { requestId: id, code: error.code, status: response.status });
    }
    throw new AppError(error.message, { status: response.status, code: error.code });
  }
  throw new AppError(`The SmartCart checkout service did not return a valid response. Reference ${id}.`,
    { status: 503, code: 'CHECKOUT_WORKER_UNAVAILABLE' });
}

export function runCheckoutOperation<T>(operation: WorkerOperation, signal?: AbortSignal): Promise<T> {
  return callWorker('/v1/operations', 'POST', JSON.stringify(operation), { signal, timeoutMs: 250_000, retryTransport: true });
}

export async function availableWorkerRetailers(): Promise<StoreRetailer[]> {
  // A sleeping checkout worker can take about a minute to start serving HTTP.
  const readiness = await callWorker<{ ready?: boolean; retailers?: StoreRetailer[] }>('/v1/readiness', 'GET', '', { timeoutMs: 80_000 });
  if (!readiness.ready) {
    throw new AppError('The checkout service is warming up or unavailable.', { status: 503, code: 'CHECKOUT_WORKER_UNAVAILABLE' });
  }
  return STORE_RETAILERS.filter(retailer => readiness.retailers?.includes(retailer));
}

export function diagnoseCheckoutWorker(retailer?: StoreRetailer): Promise<unknown> {
  return callWorker('/v1/diagnostics', retailer ? 'POST' : 'GET', retailer ? JSON.stringify({ retailer }) : '',
    { timeoutMs: 55_000, keyName: 'SMARTCART_CHECKOUT_DIAGNOSTIC_KEY' });
}
