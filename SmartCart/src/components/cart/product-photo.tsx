'use client';

import { useState, type ReactNode } from 'react';
import { ImageOff } from 'lucide-react';
import { useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

/** With a product ID, an omitted URL uses SmartCart's photo redirect. */
export function ProductPhoto({ productId, name, src, fallback, className }: {
  productId?: string;
  name: string;
  src?: string | null;
  fallback?: ReactNode;
  className?: string;
}) {
  const t = useMessages();
  const url = src === undefined && productId ? `/api/catalog/product-image?${new URLSearchParams({ id: productId })}` : src;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showPhoto = url && url !== failedUrl;
  return (
    <span className={cn('flex shrink-0 items-center justify-center overflow-hidden rounded-xl',
      showPhoto || fallback == null ? 'border border-border/50 bg-white' : 'bg-surface', className)}>
      {showPhoto ? (
        <img
          src={url}
          alt={name}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="size-full object-contain"
          onError={() => setFailedUrl(url)}
        />
      ) : fallback ?? (
        <span role="img" aria-label={t.photoUnavailable} className="text-slate-400">
          <ImageOff className="size-5" aria-hidden />
        </span>
      )}
    </span>
  );
}
