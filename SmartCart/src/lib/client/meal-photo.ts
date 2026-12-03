'use client';

import { MAX_PHOTO_BYTES, PHOTO_TYPES, type MealPhoto } from '@/lib/shared/meal-photo';

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function resizedPhoto(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const factor = Math.min(1, 1440 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * factor));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * factor));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not read the photo.');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Could not resize the photo.')), 'image/jpeg', 0.82));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareMealPhoto(file: File): Promise<MealPhoto> {
  if (!PHOTO_TYPES.some(type => type === file.type) || file.size === 0 || file.size > 24_000_000) throw new Error('Invalid photo.');
  const image = file.size > MAX_PHOTO_BYTES ? await resizedPhoto(file) : file;
  if (image.size > MAX_PHOTO_BYTES) throw new Error('Photo is too large.');
  const mimeType = PHOTO_TYPES.find(type => type === image.type);
  if (!mimeType) throw new Error('Unsupported photo type.');
  const url = await toDataUrl(image);
  return { mimeType, data: url.slice(url.indexOf(',') + 1) };
}
