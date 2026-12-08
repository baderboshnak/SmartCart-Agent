import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { checkStoreBrowser, withStoreContext } from '@/lib/checkout/browser';
import { logCheckoutFailure, withCheckoutRequest } from '@/lib/checkout/diagnostics';
import { basketTransferLines, disconnectStore, loginToStore, transferBasket } from '@/lib/checkout/service';
import { assertNoSupplierChallenge, navigateSupplier, STORE_LOGIN_PAGES } from '@/lib/checkout/supplier-navigation';
import { StoreError, type StoreRetailer } from '@/lib/checkout/types';
import { oncePerCheckoutRequest, withCheckoutOwner, type WorkerReply } from '@/lib/checkout/worker-journal';
import { CHECKOUT_MAX_BODY_BYTES, CHECKOUT_SIGNING_WINDOW_MS, validWorkerSignature, WorkerDiagnosticSchema, WorkerOperationSchema, workerSignature, type WorkerOperation } from '@/lib/checkout/worker-protocol';
import { getOrCreateCart } from '@/lib/db/carts.repository';
import { getSession } from '@/lib/db/sessions.repository';
import { AppError, ConflictError, toPublicError, ValidationError } from '@/lib/shared/errors';

interface WorkerOptions {
  db: () => Promise<Db>;
  key: Buffer;
  diagnosticKey?: Buffer;
  retailers: readonly StoreRetailer[];
  maxOperations?: number;
  readiness: () => { database: boolean; browser: boolean; chromium?: string };
  execute?: (db: Db, operation: WorkerOperation, id: string) => Promise<unknown>;
}

type WorkerAuthFailure = 'key-unconfigured' | 'invalid-headers' | 'timestamp-outside-window' | 'signature-mismatch';

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
}

const header = (request: IncomingMessage, name: string) => {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
};

async function readBody(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    length += chunk.length;
    if (length > CHECKOUT_MAX_BODY_BYTES) throw new AppError('Request body is too large.', { status: 413, code: 'CHECKOUT_BODY_TOO_LARGE' });
    parts.push(chunk);
  }
  return Buffer.concat(parts, length).toString('utf8');
}

function parseBody(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid checkout request body.');
  }
}

function requireApproved(retailers: readonly StoreRetailer[], retailer: StoreRetailer): void {
  if (!retailers.includes(retailer)) {
    throw new StoreError('The retailer has not been enabled for this checkout service.', 'STORE_ACCESS_NOT_APPROVED');
  }
}

function failure(stage: string, error: unknown): WorkerReply {
  const normalized = error instanceof z.ZodError ? new ValidationError('Invalid checkout request.') : error;
  const { status, code, message } = toPublicError(normalized);
  if (status >= 500 || error instanceof StoreError) logCheckoutFailure(stage, normalized, { status });
  if (!(normalized instanceof AppError)) return { status: 503, body: { error: {
    code: 'CHECKOUT_WORKER_FAILURE', message: 'The checkout service encountered an infrastructure failure.'
  } } };
  return { status, body: { error: { code, message } } };
}

async function executeOperation(db: Db, operation: WorkerOperation, retailers: readonly StoreRetailer[]): Promise<unknown> {
  if (operation.action === 'login') {
    requireApproved(retailers, operation.input.retailer);
    return loginToStore(db, operation.owner, operation.input);
  }
  if (operation.action === 'logout') {
    await disconnectStore(db, operation.owner, operation.retailer);
    return { retailer: operation.retailer, connected: false };
  }
  const session = await getSession(db, operation.sessionId);
  if (!session || session.expiresAt <= new Date() || (session.checkoutOwnerId ?? session._id) !== operation.owner) {
    throw new AppError('This cart does not belong to the checkout session.', { status: 403, code: 'CHECKOUT_OWNER_MISMATCH' });
  }
  const cart = await getOrCreateCart(db, session._id);
  if (cart.revision !== operation.expectedRevision) throw new ConflictError();
  requireApproved(retailers, basketTransferLines(cart, operation.storeKey).retailer);
  return transferBasket(db, session._id, cart, operation.storeKey, operation.owner, operation.existing);
}

export function createCheckoutWorker(options: WorkerOptions) {
  // Transport retries within this process can wait for the original reply.
  const active = new Map<string, { fingerprint: string; promise: Promise<WorkerReply> }>();
  const lastAuthWarning = new Map<WorkerAuthFailure, number>();
  let lastDiagnostic = 0;
  let draining = false;
  const ready = () => {
    const health = options.readiness();
    return !draining && health.database && health.browser;
  };

  function rejectSignature(response: ServerResponse, reason: WorkerAuthFailure): void {
    // Keep public responses identical and bound log volume on this public endpoint.
    const now = Date.now();
    if (now - (lastAuthWarning.get(reason) ?? 0) >= 10_000) {
      lastAuthWarning.set(reason, now);
      logCheckoutFailure('worker.authentication', undefined, { reason, code: 'CHECKOUT_SIGNATURE_INVALID' });
    }
    send(response, 401, { error: { code: 'CHECKOUT_SIGNATURE_INVALID', message: 'Checkout service authentication failed.' } });
  }

  const server = createServer({ requestTimeout: 260_000, headersTimeout: 10_000 }, async (request, response) => {
    const path = request.url ?? '';
    const method = request.method;
    if (method === 'GET' && path === '/healthz') return send(response, 200, { ok: true });
    if (method === 'GET' && path === '/readyz') return send(response, ready() ? 200 : 503, { ready: ready() });
    const operations = method === 'POST' && path === '/v1/operations';
    const readiness = method === 'GET' && path === '/v1/readiness';
    const diagnostics = (method === 'GET' || method === 'POST') && path === '/v1/diagnostics';
    if (!operations && !readiness && !diagnostics) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Unknown checkout route.' } });

    const timestamp = header(request, 'x-smartcart-time');
    const id = header(request, 'x-smartcart-id');
    const signature = header(request, 'x-smartcart-signature');
    const key = diagnostics ? options.diagnosticKey : options.key;
    if (!key) return rejectSignature(response, 'key-unconfigured');
    if (!id || !z.uuid().safeParse(id).success || !timestamp || !/^\d{13}$/u.test(timestamp) ||
      !signature || !/^[0-9a-f]{64}$/u.test(signature)) {
      return rejectSignature(response, 'invalid-headers');
    }
    if (Math.abs(Date.now() - Number(timestamp)) > CHECKOUT_SIGNING_WINDOW_MS) {
      return withCheckoutRequest(id, () => rejectSignature(response, 'timestamp-outside-window'));
    }
    request.setTimeout(10_000, () => request.destroy());
    await withCheckoutRequest(id, async () => {
      try {
        const raw = method === 'POST' ? await readBody(request) : '';
        request.setTimeout(0);
        if (!validWorkerSignature(signature, workerSignature(key, timestamp, id, method, path, raw))) {
          return rejectSignature(response, 'signature-mismatch');
        }
        if (readiness) return send(response, 200, { result: { ready: ready(), retailers: options.retailers } });
        if (diagnostics && method === 'GET') return send(response, 200, { result: {
          ...options.readiness(), ready: ready(), retailers: options.retailers, node: process.versions.node, platform: process.platform,
          arch: process.arch, legacyProxyConfigured: Boolean(process.env.SMARTCART_STORE_PROXY?.trim())
        } });
        if (!ready()) throw new AppError('The checkout service is warming up or unavailable.', { status: 503, code: 'CHECKOUT_WORKER_UNAVAILABLE' });
        if (diagnostics) {
          const { retailer } = WorkerDiagnosticSchema.parse(parseBody(raw));
          requireApproved(options.retailers, retailer);
          if (Date.now() - lastDiagnostic < 30_000) throw new StoreError('Wait before running another retailer diagnostic.', 'STORE_BUSY');
          lastDiagnostic = Date.now();
          const { result } = await withStoreContext('worker-diagnostics', undefined, async page => {
            const target = await navigateSupplier(page, retailer, STORE_LOGIN_PAGES[retailer]);
            await page.waitForLoadState('domcontentloaded');
            await assertNoSupplierChallenge(page, retailer);
            if (retailer === 'rami_levy') await page.locator('#login-user').click();
            const field = retailer === 'rami_levy' ? '#email' : '#j_username';
            await page.locator(field).waitFor({ state: 'visible', timeout: 10_000 });
            return { retailer, http: target.status(), signInForm: true, redirected: Boolean(target.request().redirectedFrom()) };
          }, 45_000);
          return send(response, 200, { result });
        }
        const operation = WorkerOperationSchema.parse(parseBody(raw));
        const fingerprint = workerSignature(key, 'operation', id, method, path, raw);
        let entry = active.get(id);
        if (entry && entry.fingerprint !== fingerprint) throw new AppError('The checkout request ID was already used.', { status: 409, code: 'CHECKOUT_REQUEST_CONFLICT' });
        if (!entry) {
          if (active.size >= (options.maxOperations ?? 8)) throw new StoreError('The checkout service is busy. Try again later.', 'STORE_BUSY');
          const promise = options.db().then(db => oncePerCheckoutRequest(db, id, fingerprint, async () => {
            try {
              const result = await withCheckoutOwner(db, operation.owner, id, () => options.execute
                ? options.execute(db, operation, id) : executeOperation(db, operation, options.retailers));
              return { status: 200, body: { result } };
            } catch (error) {
              return failure(operation.action, error);
            }
          })).finally(() => active.delete(id));
          entry = { fingerprint, promise };
          active.set(id, entry);
        }
        const reply = await entry.promise;
        return send(response, reply.status, reply.body);
      } catch (error) {
        const reply = failure('worker.request', error);
        if (reply.status === 413) response.setHeader('Connection', 'close');
        if (!response.destroyed) send(response, reply.status, reply.body);
      }
    });
  });
  return { server, drain: () => { draining = true; }, browserCheck: checkStoreBrowser };
}
