'use client';

import { AlertCircle, CheckCircle2, ExternalLink, KeyRound, Link2, Loader2, LogIn, ShieldCheck, ShoppingCart, Unlink } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { STORE_CART_URLS } from '@/lib/checkout/types';
import { api, type CheckoutStatus, type ProductLink, type StoreRetailer, type TransferResult } from '@/lib/client/api';
import { fill } from '@/lib/client/format';
import { messages } from '@/lib/i18n/messages';
import { cn } from '@/lib/utils';

const t = messages.en;
type Working = null | 'login' | 'code' | 'verify' | 'fill' | 'unlink';

function ProductLinkList({ links, store }: { links: Array<ProductLink & { detail?: string | null }>; store: string }) {
  return (
    <ul className="space-y-1">
      {links.map(link => (
        <li key={link.productCode}>
          <a href={link.url} target="_blank" rel="noopener noreferrer" className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-xs hover:bg-accent/60">
            <span className="min-w-0 truncate" dir="rtl">{link.packageCount} × {link.name}</span>
            <span className={cn('flex shrink-0 items-center gap-1', link.availableOnline ? 'text-primary' : 'text-muted-foreground')}>
              {link.availableOnline ? store : t.linksNotOnline}<ExternalLink className="size-3" />
            </span>
          </a>
          {link.detail && <p className="px-2 text-xs text-muted-foreground">{link.detail}</p>}
        </li>
      ))}
    </ul>
  );
}

/**
 * Get the basket into the customer's own store cart from any device: SmartCart's server fills the
 * cart in the customer's linked store account, and the customer opens it on their phone, tablet or
 * computer. Product links are the fallback and need no account.
 */
export function StoreCheckout({ storeKey, revision, disabled, ramiLevyBasketUrl, partOfSplit = false }: {
  storeKey: string;
  revision: number;
  disabled: boolean;
  ramiLevyBasketUrl: string | null;
  /** This store is one order of a basket split between stores. */
  partOfSplit?: boolean;
}) {
  const retailer = storeKey.split(':')[0] as StoreRetailer;
  const store = t.retailerNames[retailer] ?? retailer;
  const titleId = useId();
  const [status, setStatus] = useState<CheckoutStatus | null>(null);
  const [links, setLinks] = useState<ProductLink[] | null>(null);
  const [working, setWorking] = useState<Working>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transferResult, setTransferResult] = useState<{ revision: number; transfer: TransferResult } | null>(null);
  const transfer = transferResult?.revision === revision ? transferResult.transfer : null;

  useEffect(() => {
    let active = true;
    api.checkoutStatus().then(next => { if (active) setStatus(next); }).catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setLinks(null);
    api.basketLinks(storeKey).then(next => { if (active) setLinks(next.links); }).catch(() => { if (active) setLinks([]); });
    return () => { active = false; };
  }, [storeKey, revision]);

  if (retailer !== 'shufersal' && retailer !== 'rami_levy') return null;
  const connection = status?.connections.find(entry => entry.retailer === retailer);
  const busy = disabled || working !== null;

  async function run(kind: Working, task: () => Promise<void>) {
    setWorking(kind);
    setError(null);
    try {
      await task();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      // A login that expired on the store's side shows the login form again.
      api.checkoutStatus().then(setStatus).catch(() => {});
    } finally {
      setWorking(null);
    }
  }

  const linked = () => api.checkoutStatus().then(setStatus);
  const sendBasket = async () => {
    setTransferResult(null);
    const { transfer } = await api.sendToStore(revision, storeKey);
    setTransferResult({ revision, transfer });
  };
  const fillAfterLogin = async () => {
    setWorking('fill');
    await sendBasket();
    await linked().catch(() => {});
  };
  const login = () => run('login', async () => {
    await api.storeLogin({ retailer, username, password });
    setPassword('');
    await fillAfterLogin();
  });
  const sendCode = () => run('code', async () => {
    await api.storeLogin({ retailer, username });
    setCodeSent(true);
  });
  const verify = () => run('verify', async () => {
    await api.storeLogin({ retailer, code });
    setCode('');
    setCodeSent(false);
    await fillAfterLogin();
  });
  const fillCart = () => run('fill', sendBasket);
  const unlink = () => run('unlink', async () => {
    await api.storeLogout(retailer);
    setTransferResult(null);
    await linked();
  });

  const notAdded = transfer?.lines.filter(line => line.status !== 'ADDED') ?? [];
  const ResultIcon = notAdded.length ? AlertCircle : CheckCircle2;

  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-2xl border border-border/70 bg-card p-4 shadow-soft">
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary"><ShoppingCart className="size-5" /></span>
        <div className="min-w-0">
          <h3 id={titleId} className="font-semibold">{fill(partOfSplit ? t.checkoutTitleSplit : t.checkoutTitle, { store })}</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {status && !status.enabled ? t.checkoutUnavailable : fill(t.checkoutHelp, { store })}
          </p>
        </div>
      </div>

      {status?.enabled && connection?.connected && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-primary">
              <Link2 className="size-3.5" />
              {connection.account ? fill(t.checkoutLinked, { account: connection.account }) : fill(t.checkoutLinkedNoName, { store })}
            </span>
            <Button size="sm" variant="ghost" className="h-7 text-muted-foreground" disabled={busy} onClick={unlink}>
              {working === 'unlink' ? <Loader2 className="animate-spin" /> : <Unlink />}{t.checkoutUnlink}
            </Button>
          </div>
          <Button className="w-full" disabled={busy} onClick={fillCart}>
            {working === 'fill' ? <Loader2 className="animate-spin" /> : <ShoppingCart />}
            {working === 'fill' ? t.checkoutFilling : fill(t.checkoutFill, { store })}
          </Button>
        </div>
      )}

      {status?.enabled && connection && !connection.connected && (
        <form
          className="space-y-2"
          onSubmit={event => {
            event.preventDefault();
            if (retailer === 'shufersal') void login();
            else if (codeSent) void verify();
            else void sendCode();
          }}
        >
          <label className="block space-y-1 text-xs font-medium">
            <span>{fill(t.checkoutEmail, { store })}</span>
            <Input
              type="email"
              inputMode="email"
              autoComplete="username"
              value={username}
              disabled={busy || codeSent}
              onChange={event => setUsername(event.target.value)}
            />
          </label>
          {retailer === 'shufersal' && (
            <label className="block space-y-1 text-xs font-medium">
              <span>{t.checkoutPassword}</span>
              <Input type="password" autoComplete="current-password" value={password} disabled={busy} onChange={event => setPassword(event.target.value)} />
            </label>
          )}
          {retailer === 'rami_levy' && !codeSent && <p className="text-xs text-muted-foreground">{t.checkoutRamiLevyHint}</p>}
          {retailer === 'rami_levy' && codeSent && (
            <label className="block space-y-1 text-xs font-medium">
              <span>{t.checkoutCodeLabel}</span>
              <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} disabled={busy} onChange={event => setCode(event.target.value.replace(/\D/gu, ''))} />
              <button
                type="button"
                className="font-normal text-muted-foreground underline underline-offset-2"
                disabled={busy}
                onClick={() => { setCodeSent(false); setCode(''); setError(null); }}
              >
                {t.checkoutNewCode}
              </button>
            </label>
          )}
          <Button
            type="submit"
            className="w-full"
            disabled={busy || !/^\S+@\S+\.\S+$/u.test(username.trim()) || (retailer === 'shufersal' && !password) || (codeSent && code.length < 4)}
          >
            {working ? <Loader2 className="animate-spin" /> : codeSent ? <KeyRound /> : <LogIn />}
            {working === 'fill'
              ? t.checkoutFilling
              : retailer === 'shufersal' ? fill(t.checkoutLinkAccount, { store }) : codeSent ? t.checkoutVerify : t.checkoutSendCode}
          </Button>
          <p className="flex gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />{fill(t.checkoutPrivacy, { store })}
          </p>
        </form>
      )}

      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

      {transfer && (
        <div className="space-y-2.5 rounded-xl bg-accent/40 p-3 text-xs">
          <p className="flex items-start gap-1.5 font-semibold">
            <ResultIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
            {fill(t.checkoutResult, { added: transfer.added, total: transfer.lines.length, store })}
          </p>
          {notAdded.length > 0 && (
            <div>
              <p className="font-semibold">{fill(t.checkoutNotAdded, { store })}</p>
              <ProductLinkList store={store} links={notAdded.map(line => ({ ...line, availableOnline: line.status !== 'NOT_FOUND_ONLINE', onlineCode: null }))} />
            </div>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <Button asChild variant={transfer && retailer === 'shufersal' ? 'default' : 'outline'} className="min-h-11 w-full">
          <RetailerCartLink href={STORE_CART_URLS[retailer]}><ExternalLink />{retailer === 'rami_levy' ? t.checkoutOpenRamiLevy : fill(t.checkoutOpenCart, { store })}</RetailerCartLink>
        </Button>
        <p className="text-xs text-muted-foreground">{retailer === 'rami_levy' ? t.checkoutRamiLevyOpenHint : fill(t.checkoutOpenHint, { store })}</p>
      </div>

      <details className="group rounded-xl border border-border/70 p-3" open={status ? !status.enabled : false}>
        <summary className="cursor-pointer text-sm font-semibold select-none">{t.linksTitle}</summary>
        {retailer === 'rami_levy' && ramiLevyBasketUrl && (
          <div className="my-2 space-y-1.5">
            <Button asChild variant="outline" className="min-h-11 w-full">
              <RetailerCartLink href={busy ? undefined : ramiLevyBasketUrl} aria-disabled={busy}><ShoppingCart />{t.checkoutRamiLevyLoad}</RetailerCartLink>
            </Button>
            <p className="text-xs text-muted-foreground">{t.checkoutRamiLevyLoadHint}</p>
          </div>
        )}
        <p className="mt-1 text-xs text-muted-foreground">{fill(t.linksHelp, { store })}</p>
        <div className="mt-2">
          {links === null
            ? <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />{fill(t.linksLoading, { store })}</p>
            : <ProductLinkList links={links} store={store} />}
        </div>
      </details>
      <p className="text-xs text-muted-foreground">{t.checkoutPriceNote}</p>
    </section>
  );
}
