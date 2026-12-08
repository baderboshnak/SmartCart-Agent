import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { STORE_RETAILERS } from '@/lib/checkout/types';
import { ConfigurationError } from '@/lib/shared/errors';

const retailer = z.enum(STORE_RETAILERS);
const owner = z.uuid();
const account = z.string().trim().email().max(200);
export const StoreLoginSchema = z.union([
  z.object({ retailer, code: z.string().trim().regex(/^\d{4,8}$/u) }).strict(),
  z.object({ retailer: z.literal('shufersal'), username: account, password: z.string().min(1).max(200) }).strict(),
  z.object({ retailer: z.literal('rami_levy'), username: account }).strict()
]);
export const StoreTransferSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  storeKey: z.string().trim().min(1).max(120).optional(),
  existing: z.enum(['keep', 'replace']).optional()
}).strict();
export const WorkerOperationSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('login'), owner, input: StoreLoginSchema }).strict(),
  z.object({ action: z.literal('logout'), owner, retailer }).strict(),
  z.object({ action: z.literal('transfer'), owner, sessionId: owner, ...StoreTransferSchema.shape }).strict()
]);
export type WorkerOperation = z.infer<typeof WorkerOperationSchema>;
export const WorkerDiagnosticSchema = z.object({ retailer }).strict();
export const CHECKOUT_MAX_BODY_BYTES = 8_192;
export const CHECKOUT_SIGNING_WINDOW_MS = 120_000;

export function readWorkerKey(name = 'SMARTCART_CHECKOUT_SERVICE_KEY'): Buffer {
  const raw = process.env[name]?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/iu.test(raw)) throw new ConfigurationError(`${name} must contain 32 random bytes encoded as 64 hexadecimal characters.`);
  return Buffer.from(raw, 'hex');
}

export function workerSignature(key: Buffer, timestamp: string, id: string, method: string, path: string, body: string): string {
  return createHmac('sha256', key).update(JSON.stringify([timestamp, id, method, path, body])).digest('hex');
}

export function validWorkerSignature(received: string | undefined, expected: string): boolean {
  return Boolean(received && /^[0-9a-f]{64}$/u.test(received) && timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex')));
}
