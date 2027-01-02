'use client';

import { fill, priceAge } from '@/lib/client/format';
import { useMessages } from '@/lib/i18n/locale';

/** When the shown prices were published. Before yesterday, they may be wrong by now. */
export function PricesUpdated({ from }: { from: string }) {
  const t = useMessages();
  const { label, old } = priceAge(from, t.lang);
  const text = fill(t.pricesUpdated, { time: label });
  return old
    ? <p className="text-sm font-medium text-gold-foreground">{text}. {t.pricesMayHaveChanged}</p>
    : <p className="text-sm text-muted-foreground">{text}</p>;
}
