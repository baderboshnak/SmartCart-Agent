'use client';

import type { ComponentProps } from 'react';
import { useMessages } from '@/lib/i18n/locale';

export function RetailerCartLink(props: ComponentProps<'a'>) {
  const t = useMessages();
  return <a {...props} target="_blank" rel="noopener noreferrer" aria-description={t.opensInTab} />;
}
