'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Check, Copy, Users } from 'lucide-react';
import { ProductPhoto } from '@/components/cart/product-photo';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import { groupCopy } from '@/lib/i18n/group';
import { useMessages } from '@/lib/i18n/locale';
import type { ChatAttachment as Attachment } from '@/lib/shared/types';

export function ChatAttachment({ attachment }: { attachment: Exclude<Attachment, { type: 'basketTransfer' }> }) {
  const t = groupCopy[useMessages().lang];
  const [link, setLink] = useState('');
  const [copied, setCopied] = useState(false);

  if (attachment.type === 'productPhotos') {
    return (
      <ol className="grid grid-cols-3 gap-2">
        {attachment.candidates.map((candidate, index) => (
          <li key={candidate.productId} className="min-w-0 rounded-xl border border-border/70 bg-card p-1.5 sm:p-2">
            <figure>
              <div className="relative">
                <ProductPhoto productId={candidate.productId} name={candidate.name} className="aspect-square w-full" />
                <span className="absolute start-1 top-1 flex size-6 items-center justify-center rounded-full bg-foreground text-xs font-semibold text-background">{index + 1}</span>
              </div>
              <figcaption dir="auto" className="mt-1 text-xs leading-snug break-words"><MixedText text={candidate.name} /></figcaption>
            </figure>
          </li>
        ))}
      </ol>
    );
  }

  const path = `/group/${encodeURIComponent(attachment.token)}`;
  async function copyLink() {
    const url = new URL(path, window.location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setLink(url);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button asChild size="sm"><Link href={path}><Users />{t.open}</Link></Button>
      <Button size="sm" variant="outline" onClick={() => void copyLink()}>
        {copied ? <Check /> : <Copy />}{copied ? t.copied : t.copy}
      </Button>
      {link && <input dir="ltr" aria-label={t.link} onFocus={event => event.currentTarget.select()} readOnly value={link}
        className="w-full rounded-lg border border-border bg-card px-2 py-1 text-sm" />}
    </div>
  );
}
