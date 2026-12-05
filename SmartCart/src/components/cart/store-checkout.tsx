'use client';

import { AlertCircle, CheckCircle2, ExternalLink, KeyRound, Link2, Loader2, LogIn, ShieldCheck, ShoppingCart, Unlink } from 'lucide-react';
import { useContext, useEffect, useId, useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { StoreWebsiteQuote } from '@/components/cart/store-website-quote';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MixedText } from '@/components/ui/mixed-text';
import { isStoreRetailer, STORE_CART_URLS } from '@/lib/checkout/types';
import { api, type CartEditHandler, type CartView, type ProductLink } from '@/lib/client/api';
import { CheckoutSyncContext } from '@/lib/client/checkout-sync';
import { fill } from '@/lib/client/format';
import { localizedError, useMessages } from '@/lib/i18n/locale';
import type { CartLineView, OnlineQuoteProduct } from '@/lib/shopping/cart-view';
import { cn } from '@/lib/utils';

type Working = null | 'login' | 'code' | 'verify' | 'unlink' | 'purchase';

function ProductLinkList({ links, store }: { links: Array<ProductLink & { detail?: string | null }>; store: string }) {
  const t = useMessages();
  return (
    <ul className="space-y-1">
      {links.map((link, index) => (
        <li key={link.productCode ?? `${link.name}:${index}`}>
          <a href={link.url} target="_blank" rel="noopener noreferrer" className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-xs hover:bg-accent/60">
            <span className="min-w-0 truncate">{link.packageCount} × <bdi><MixedText text={link.name} /></bdi></span>
            <span className={cn('flex shrink-0 items-center gap-1', link.availableOnline ? 'text-primary' : 'text-muted-foreground')}>
              {link.availableOnline ? store : link.lookupFailed || !link.productCode ? fill(t.linksSearch, { store }) : t.linksNotOnline}
              <ExternalLink className="size-3" />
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
const barcode = (code: string | null | undefined) => code?.replace(/^0+/u, '') ?? '';

export function StoreCheckout({ storeKey, revision, disabled, ramiLevyBasketUrl, splitLines, products, lines, cartItems, onEdit, onAsk }: {
  storeKey: string;
  revision: number;
  disabled: boolean;
  ramiLevyBasketUrl: string | null;
  /** The priced cart lines bought in this store. */
  lines: CartLineView[];
  cartItems: CartView['items'];
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
  /** The priced lines assigned to this order when the basket is split. */
  splitLines?: CartLineView[];
  products: OnlineQuoteProduct[];
}) {
  const t = useMessages();
  const retailerKey = storeKey.split(':')[0]!;
  const retailer = isStoreRetailer(retailerKey) ? retailerKey : null;
  const store = retailer ? t.retailerNames[retailer] : retailerKey;
  const titleId = useId();
  const checkout = useContext(CheckoutSyncContext)!;
  const { status, statusError } = checkout;
  const [links, setLinks] = useState<ProductLink[] | null>(null);
  const [working, setWorking] = useState<Working>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [purchaseRevision, setPurchaseRevision] = useState<number | null>(null);
  const entry = checkout.orders[storeKey];
  const current = entry?.revision === revision ? entry : null;
  const transfer = current?.state === 'saved' ? current.transfer : null;

  useEffect(() => {
    let active = true;
    setLinks(null);
    api.basketLinks(storeKey).then(next => { if (active) setLinks(next.storeKey === storeKey ? next.links : []); }).catch(() => { if (active) setLinks([]); });
    return () => { active = false; };
  }, [storeKey, revision]);

  if (!retailer) return null;
  const connection = status?.connections.find(entry => entry.retailer === retailer);
  const busy = disabled || working !== null;
  // The store cart is only worth opening once SmartCart has finished filling it (or failed to):
  // while the linked-account check or the sync for this basket is still running, the link waits.
  const statusLoading = !status && !statusError;
  const syncPending = statusLoading || (Boolean(status?.enabled && connection?.connected) &&
    (disabled || !current || current.state === 'syncing' || current.state === 'choice'));

  async function run(kind: Working, task: () => Promise<void>) {
    setWorking(kind);
    setError(null);
    try {
      await task();
    } catch (caught) {
      setError(localizedError(t, caught));
      // A login that expired on the store's side shows the login form again.
      void checkout.refresh();
    } finally {
      setWorking(null);
    }
  }

  const connectionChanged = async () => {
    await checkout.refresh();
    checkout.retry(storeKey);
  };
  const login = () => run('login', async () => {
    await api.storeLogin({ retailer, username, password });
    setPassword('');
    await connectionChanged();
  });
  const sendCode = () => run('code', async () => {
    await api.storeLogin({ retailer, username });
    setCodeSent(true);
  });
  const verify = () => run('verify', async () => {
    await api.storeLogin({ retailer, code });
    setCode('');
    setCodeSent(false);
    await connectionChanged();
  });
  const unlink = () => run('unlink', async () => {
    await api.storeLogout(retailer);
    await connectionChanged();
  });
  const recordPurchase = () => run('purchase', async () => {
    await api.recordPurchase(storeKey, revision);
    setPurchaseRevision(revision);
  });

  const notAdded = transfer?.lines.filter(line => line.status !== 'ADDED') ?? [];
  // Lines whose product the store's website does not sell: the customer picks a replacement it sells
  // (or drops the line) before opening the store cart. A failed lookup proves nothing, so it is ignored.
  const notOnlineCodes = new Set([
    ...(links ?? []).filter(link => link.productCode && !link.availableOnline && !link.lookupFailed).map(link => barcode(link.productCode)),
    ...notAdded.filter(line => line.status === 'NOT_FOUND_ONLINE').map(line => barcode(line.productCode))
  ].filter(Boolean));
  const notOnline = lines
    .filter(line => line.products.some(product => notOnlineCodes.has(barcode(product.productId.split(':').at(-1)))))
    .map(line => ({ itemId: line.itemId, product: line.product, reason: t.itemUnavailable }));
  const ResultIcon = notAdded.length ? AlertCircle : CheckCircle2;

  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-2xl border border-border/70 bg-card p-4 shadow-soft">
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary"><ShoppingCart className="size-5" /></span>
        <div className="min-w-0">
          <h3 id={titleId} className="font-semibold">{fill(splitLines ? t.checkoutTitleSplit : t.checkoutTitle, { store })}</h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {status && !status.enabled ? t.checkoutUnavailable : !connection?.connected && fill(t.checkoutHelp, { store })}
          </p>
        </div>
      </div>

      {splitLines && (
        <ul aria-label={fill(t.checkoutAssigned, { store })} className="space-y-1.5 rounded-xl bg-surface p-3 text-sm">
          {splitLines.flatMap(line => line.products.map(product => (
            <li key={`${line.itemId}:${product.productId}`} className="flex items-start gap-2">
              <span className="shrink-0 tabular-nums text-muted-foreground">{product.packageCount} ×</span>
              <bdi className="min-w-0"><MixedText text={product.name} /></bdi>
            </li>
          )))}
        </ul>
      )}

      <StoreWebsiteQuote storeKey={storeKey} products={products} />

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
            {retailer === 'shufersal' ? fill(t.checkoutLinkAccount, { store }) : codeSent ? t.checkoutVerify : t.checkoutSendCode}
          </Button>
          <p className="flex gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />{fill(t.checkoutPrivacy, { store })}
          </p>
        </form>
      )}

      {notOnline.length > 0 && (
        <div role="alert" className="space-y-2 rounded-xl border border-gold/50 bg-gold-soft/60 p-3 text-xs">
          <p className="flex items-start gap-1.5 font-semibold text-gold-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />{fill(t.notOnlineTitle, { store })}
          </p>
          <ul className="list-inside list-disc space-y-0.5 ps-1">
            {notOnline.map(line => <li key={line.itemId}><bdi><MixedText text={line.product} /></bdi></li>)}
          </ul>
          <p className="text-muted-foreground">{fill(t.notOnlineBody, { store })}</p>
          <StoreSubstitutes key={revision} storeKey={storeKey} items={notOnline} cartItems={cartItems} revision={revision}
            busy={disabled} onEdit={onEdit} onAsk={onAsk} onlineOnly />
        </div>
      )}

      <div className="space-y-1.5">
        {syncPending
          ? <Button variant={notOnline.length ? 'outline' : 'success'} className="min-h-11 w-full" disabled aria-busy>
            <Loader2 className="animate-spin" />{fill(t.checkoutWaitSync, { store })}
          </Button>
          : <Button asChild variant={notOnline.length ? 'outline' : 'success'} className="min-h-11 w-full">
            <RetailerCartLink href={STORE_CART_URLS[retailer]}>
              <ExternalLink />{fill(notOnline.length ? t.checkoutOpenAnyway : t.checkoutOpenCart, { store })}
            </RetailerCartLink>
          </Button>}
        {status?.enabled && connection?.connected && (
          <p className="text-xs text-muted-foreground">{retailer === 'rami_levy' ? t.checkoutRamiLevyOpenHint : fill(t.checkoutOpenHint, { store })}</p>
        )}
      </div>

      {current?.state === 'choice' && (
        <div role="alert" className="space-y-2.5 rounded-xl border border-gold/50 bg-gold-soft/60 p-3 text-xs">
          <p className="flex items-start gap-1.5 font-semibold text-gold-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />{fill(t.existingCartQuestion, { store, count: current.count })}
          </p>
          <p className="text-muted-foreground">{t.existingCartHelp}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => checkout.choose(storeKey, 'keep')}>{t.existingCartKeep}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => checkout.choose(storeKey, 'replace')}>{t.existingCartReplace}</Button>
          </div>
        </div>
      )}

      {current?.state === 'syncing' && (
        <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />{fill(t.checkoutSyncing, { store })}
        </p>
      )}

      {statusError && (
        <div role="alert" className="space-y-1 text-xs text-destructive">
          <p>{fill(t.checkoutStatusError, { store })}</p>
          <Button size="sm" variant="ghost" onClick={() => void checkout.refresh()}>{t.checkoutRetry}</Button>
        </div>
      )}

      {current?.state === 'failed' && (
        <div role="alert" className="space-y-1 text-xs text-destructive">
          <p>{fill(t.checkoutSyncFailed, { store, error: localizedError(t, current) })}</p>
          {connection?.connected && <Button size="sm" variant="ghost" disabled={busy} onClick={() => checkout.retry(storeKey)}>{t.checkoutRetry}</Button>}
        </div>
      )}

      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

      {transfer && (
        <div className="space-y-2.5 rounded-xl bg-accent/40 p-3 text-xs">
          <p role="status" className="flex items-start gap-1.5 font-semibold">
            <ResultIcon className={cn('mt-0.5 size-3.5 shrink-0', notAdded.length ? 'text-gold-foreground' : 'text-primary')} />
            {fill(t.checkoutResult, { added: transfer.added, total: transfer.lines.length, store })}
          </p>
          {transfer.added > 0 && <p className="text-muted-foreground">{t.checkoutRefreshSupplier}</p>}
          {transfer.removed > 0 && <p className="text-muted-foreground">{fill(t.checkoutRemoved, { count: transfer.removed })}</p>}
          {notAdded.length > 0 && (
            <div role="alert">
              <p className="font-semibold text-gold-foreground">{fill(t.checkoutNotAdded, { store })}</p>
              <ProductLinkList store={store} links={notAdded.map(line => ({ ...line, availableOnline: false,
                detail: t.lang === 'en' ? line.detail : line.productCode === null ? t.missingCode
                  : line.status === 'NOT_FOUND_ONLINE' ? t.itemUnavailable : line.savedQuantity === undefined ? t.unconfirmedQuantity
                    : fill(t.savedQuantity, { saved: line.savedQuantity, requested: line.packageCount }),
                lookupFailed: line.status !== 'NOT_FOUND_ONLINE', onlineCode: null }))} />
            </div>
          )}
        </div>
      )}

      <details className="group rounded-xl border border-border/70 p-3" open={status?.enabled === false || Boolean(statusError)}>
        <summary className="cursor-pointer text-sm font-semibold select-none">{splitLines ? fill(t.checkoutManual, { store }) : t.linksTitle}</summary>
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
            : links.length ? <ProductLinkList links={links} store={store} /> : <p className="text-xs text-muted-foreground">{t.checkoutLinksUnavailable}</p>}
        </div>
      </details>
      {products.length > 0 && (purchaseRevision === revision
        ? <p role="status" className="flex items-center gap-1.5 text-xs font-medium text-primary"><CheckCircle2 className="size-4" />{t.purchaseRecorded}</p>
        : <Button variant="outline" disabled={busy} onClick={recordPurchase}>
          {working === 'purchase' ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}{t.recordPurchase}
        </Button>)}
      <p className="text-xs text-muted-foreground">{t.checkoutPriceNote}</p>
    </section>
  );
}
