'use client';

import { useState } from 'react';
import { ImageOff } from 'lucide-react';
import { useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

/** An explicit null shows the placeholder. An omitted URL uses SmartCart's photo redirect. */
export function ProductPhoto({ productId, name, src, className }: { productId: string; name: string; src?: string | null; className?: string }) {
  const t = useMessages();
  const url = src === undefined ? `/api/catalog/product-image?${new URLSearchParams({ id: productId })}` : src;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <span className={cn('flex shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border/50 bg-white', className)}>
      {!url || failedUrl === url ? (
        <span role="img" aria-label={t.photoUnavailable} className="text-slate-400">
          <ImageOff className="size-5" aria-hidden />
        </span>
      ) : (
        <img
          src={url}
          alt={name}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="size-full object-contain"
          onError={() => setFailedUrl(url)}
        />
      )}
    </span>
  );
}
