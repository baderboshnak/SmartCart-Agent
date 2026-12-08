import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError, ConfigurationError } from '@/lib/shared/errors';

const requestContext = new AsyncLocalStorage<string>();

export function withCheckoutRequest<T>(id: string, task: () => T): T {
  return requestContext.run(id, task);
}

/** Classify error strings without sending those strings (or Playwright call logs) to logs. */
export function checkoutFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const message = error.message;
  if (error instanceof ConfigurationError) {
    if (message.startsWith('SMARTCART_CHECKOUT_SERVICE_URL ')) return 'worker-service-url';
    if (message.startsWith('SMARTCART_CHECKOUT_SERVICE_KEY ')) return 'worker-service-key';
    if (message.startsWith('SMARTCART_CHECKOUT_DIAGNOSTIC_KEY ')) return 'worker-diagnostic-key';
    return 'configuration';
  }
  if (/browsers\.json/u.test(message)) return 'browser-manifest-missing';
  if (/Executable doesn.t exist|spawn .*ENOENT/u.test(message)
    || ('code' in error && error.code === 'ENOENT')) return 'browser-executable-missing';
  if (/error while loading shared libraries|missing dependencies/u.test(message)) return 'browser-system-dependencies';
  if (/sandbox|Operation not permitted/iu.test(message)) return 'browser-sandbox-or-permission';
  if (/ERR_(?:PROXY|TUNNEL)|invalid proxy/iu.test(message)) return 'network-proxy';
  if (/ERR_(?:CERT|SSL)/u.test(message)) return 'network-tls';
  if (/ERR_NAME_NOT_RESOLVED/u.test(message)) return 'network-dns';
  if (/ERR_CONNECTION_|ERR_NETWORK_CHANGED|ERR_TIMED_OUT/u.test(message)) return 'network-connection';
  if (error.name === 'TimeoutError') return 'timeout';
  if (/Target page, context or browser has been closed|Browser closed/u.test(message)) return 'browser-closed';
  if (error.name.startsWith('Mongo')) return 'database';
  if ('code' in error && (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND')) return 'module-missing';
  return 'unexpected';
}

export function logCheckoutFailure(stage: string, error: unknown, details: Record<string, string | number | boolean | null> = {}): void {
  const reason = checkoutFailureReason(error);
  const code = error instanceof AppError ? error.code : undefined;
  console.warn('[checkout]', JSON.stringify({ requestId: requestContext.getStore(), stage, reason, code, ...details }));
}
