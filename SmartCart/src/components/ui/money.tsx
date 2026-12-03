import { ilsParts } from '@/lib/client/format';
import { useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

/** A large price with a smaller shekel sign, for headline totals. */
export function Money({ value, className }: { value: number | null | undefined; className?: string }) {
  const t = useMessages();
  if (typeof value !== 'number' || !Number.isFinite(value)) return <span className={className}>—</span>;
  return (
    <span className={cn('tabular-nums', className)}>
      {ilsParts(value, t.lang).map((part, index) => part.type === 'currency'
        ? <span key={index} className="me-[0.06em] align-[0.3em] font-sans text-[0.62em] font-semibold">{part.value}</span>
        : <span key={index}>{part.value}</span>)}
    </span>
  );
}
