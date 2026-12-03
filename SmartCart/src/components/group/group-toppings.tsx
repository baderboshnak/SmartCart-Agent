'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, RefreshCw, Users } from 'lucide-react';
import { LogoMark } from '@/components/brand/logo-mark';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import { ApiError, api } from '@/lib/client/api';
import { groupCopy } from '@/lib/i18n/group';
import { messages } from '@/lib/i18n/messages';
import type { ToppingPollView } from '@/lib/shared/topping-poll';

function voterId(token: string) {
  const key = `smartcart.group.${token}`;
  try {
    const saved = localStorage.getItem(key);
    if (saved) return saved;
    const id = crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

export function GroupToppings({ token }: { token: string }) {
  const [poll, setPoll] = useState<ToppingPollView | null>(null);
  const [error, setError] = useState<'unavailable' | 'retry' | null>(null);
  const [busy, setBusy] = useState<'vote' | 'import' | 'refresh' | null>(null);
  const guest = useRef('');
  const locale = poll?.language ?? 'he';
  const t = groupCopy[locale];

  useEffect(() => {
    const controller = new AbortController();
    guest.current = voterId(token);
    api.toppingPoll(token, guest.current, controller.signal).then(setPoll, (failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof ApiError && failure.status === 404 ? 'unavailable' : 'retry');
    });
    return () => controller.abort();
  }, [token]);

  async function act(action: 'vote' | 'import' | 'refresh', choice?: string) {
    setBusy(action);
    setError(null);
    try {
      if (action === 'import') {
        await api.importToppingPoll(token);
        window.location.assign('/');
        return;
      }
      const updated = action === 'vote' && choice
        ? await api.voteForTopping(token, guest.current, choice)
        : await api.toppingPoll(token, guest.current);
      setPoll(updated);
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 404 ? 'unavailable' : 'retry');
      if (action !== 'refresh') {
        const latest = await api.toppingPoll(token, guest.current).catch(() => null);
        if (latest) setPoll(latest);
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <main dir={messages[locale].dir} lang={locale} className="mx-auto flex min-h-svh w-full max-w-xl flex-col gap-7 px-5 py-8 sm:py-14">
      <Link href="/" className="flex w-fit items-center gap-3 font-semibold"><LogoMark />SmartCart</Link>
      <section className="space-y-5 rounded-3xl border border-border/70 bg-card p-5 shadow-soft sm:p-8">
        {!poll ? (
          <div className="space-y-3">
            <p role={error ? 'alert' : 'status'}>{error ? t[error] : t.loading}</p>
            {error === 'retry' && <Button variant="outline" onClick={() => void act('refresh')} disabled={Boolean(busy)}>{t.refresh}</Button>}
          </div>
        ) : (
          <>
            <header className="space-y-2">
              <h1 dir="auto" className="text-3xl font-semibold tracking-tight"><MixedText text={poll.title} /></h1>
              <p className="text-muted-foreground">{poll.closed ? t.closed : t.choose}</p>
            </header>
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {poll.toppings.map(option => (
                <li key={option.id}>
                  <button
                    type="button"
                    aria-pressed={poll.choice === option.id}
                    disabled={poll.closed || Boolean(busy)}
                    onClick={() => void act('vote', option.id)}
                    className="flex min-h-14 w-full items-center gap-2 rounded-xl border border-border px-3 py-2 text-start font-medium aria-pressed:border-primary aria-pressed:bg-accent enabled:hover:bg-accent disabled:cursor-default"
                  >
                    <span className="flex-1"><MixedText text={option.name} /></span>
                    <span className="tabular-nums text-muted-foreground">{option.votes}</span>
                    {poll.choice === option.id && <Check className="size-4 text-primary" aria-hidden />}
                  </button>
                </li>
              ))}
            </ul>
            {poll.choice && !poll.closed && <p role="status" className="text-sm text-primary">{t.saved}</p>}
            <footer className="flex flex-wrap items-center gap-3 border-t border-border/70 pt-4">
              <span className="flex flex-1 items-center gap-2 whitespace-nowrap text-sm text-muted-foreground"><Users className="size-4" aria-hidden />{t.guests} · {poll.voters}</span>
              <Button variant="outline" onClick={() => void act('refresh')} disabled={Boolean(busy)}><RefreshCw />{t.refresh}</Button>
              {poll.isHost && (
                <Button disabled={Boolean(busy) || !poll.voters} onClick={() => void act('import')}>
                  {busy === 'import' ? t.importing : poll.closed ? t.build : t.finish}
                </Button>
              )}
            </footer>
            {error && <p role="alert" className="text-sm text-destructive">{t[error]}</p>}
          </>
        )}
      </section>
    </main>
  );
}
