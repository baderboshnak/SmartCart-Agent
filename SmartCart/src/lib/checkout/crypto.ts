import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { ConfigurationError } from '@/lib/shared/errors';

// Store sessions (the cookies that keep a customer signed in to Shufersal or Rami Levy) are
// secrets. They are stored only in this AES-256-GCM form; the key never leaves the server.

const VERSION = 'v1';

export function parseSessionKey(value: string | undefined | null): Buffer {
  const encoded = value?.trim() ?? '';
  const encoding = /^[0-9a-f]{64}$/iu.test(encoded) ? 'hex' : 'base64';
  const key = Buffer.from(encoded, encoding);
  if (key.length !== 32) {
    throw new ConfigurationError('SMARTCART_STORE_SESSION_KEY must be 32 random bytes encoded as base64 or 64 hexadecimal characters.');
  }
  return key;
}

export function encryptJson(value: unknown, key: Buffer, associatedData: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(associatedData, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [VERSION, iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}

/** Decrypts a value from encryptJson. The associated data must match, so a session cannot be moved to another customer. */
export function decryptJson<T>(payload: string, key: Buffer, associatedData: string): T {
  const [version, iv, tag, data] = payload.split('.');
  if (version !== VERSION || !iv || !tag || !data) throw new Error('Unknown store session format.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}
