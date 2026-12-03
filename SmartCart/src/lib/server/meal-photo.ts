import { z } from 'zod';
import { MAX_PHOTO_BASE64, MAX_PHOTO_BYTES, PHOTO_TYPES, type MealPhoto } from '@/lib/shared/meal-photo';
import { ValidationError } from '@/lib/shared/errors';

export const MealPhotoSchema = z.object({
  mimeType: z.enum(PHOTO_TYPES),
  data: z.string().min(1).max(MAX_PHOTO_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/u)
});

export function verifyMealPhoto(photo: MealPhoto): void {
  const bytes = Buffer.from(photo.data, 'base64');
  if (!bytes.length || photo.data.length % 4 || bytes.length > MAX_PHOTO_BYTES) throw new ValidationError('The photo is invalid or too large.');
  const valid = photo.mimeType === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : photo.mimeType === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new ValidationError('Upload a JPEG, PNG or WebP photo.');
}

export async function readMealAgentRequest(request: Request): Promise<unknown> {
  const limit = MAX_PHOTO_BASE64 + 16_000;
  if (Number(request.headers.get('content-length')) > limit) throw new ValidationError('The photo request is too large.');
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let body = '';
  if (reader) {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          void reader.cancel().catch(() => {});
          throw new ValidationError('The photo request is too large.');
        }
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  }
  try {
    return JSON.parse(body + decoder.decode()) as unknown;
  } catch {
    throw new ValidationError('Request body must be valid JSON.');
  }
}
