'use client';

import { AlertCircle, ChevronDown, ExternalLink, KeyRound, Link2, Loader2, LogIn, ShieldCheck, ShoppingCart, Unlink } from 'lucide-react';
import { useContext, useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { checkoutBarcode, isStoreRetailer, STORE_CART_URLS } from '@/lib/checkout/types';
import { api, type CartEditHandler, type CartView } from '@/lib/client/api';
import { CheckoutSyncContext, useCheckoutConfirmation } from '@/lib/client/checkout-sync';
import { fill } from '@/lib/client/format';
import { localizedError, localizedStore, useMessages } from '@/lib/i18n/locale';
import type { CartLineView } from '@/lib/shopping/cart-view';
import { cn } from '@/lib/utils';

type Working = null | 'login' | 'code' | 'verify' | 'unlink';

export function StoreCheckout({ storeKey, storeName, revision, disabled, isSplit, lines, cartItems, onEdit, onAsk, manual, onToggleManual, verifyOnly = false }: {
  storeKey: string;
  storeName: string;
  revision: number;
  disabled: boolean;
  lines: CartLineView[];
  cartItems: CartView['items'];
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
  isSplit: boolean;
  manual: boolean;
  onToggleManual?: () => void;
  verifyOnly?: boolean;
}) {
  const t = useMessages();
  const retailer = storeKey.split(':')[0]!;
  const checkout = useContext(CheckoutSyncContext)!;
  const { status, statusError } = checkout;
  const [working, setWorking] = useState<Working>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entry = checkout.orders[storeKey];
  const current = !verifyOnly && entry?.revision === revision ? entry : null;
  const transfer = current?.state === 'saved' ? current.transfer : null;
  const confirmed = useCheckoutConfirmation(transfer?.validUntil);

  if (!isStoreRetailer(retailer)) return null;
  const store = isSplit ? localizedStore(t, storeName) : t.retailerNames[retailer];
  const connection = status?.connections.find(entry => entry.retailer === retailer);
  const canSignIn = Boolean(status?.enabled && connection);
  const linked = canSignIn && Boolean(connection?.connected);
  const busy = disabled || working !== null;
  const statusLoading = !status && !statusError;
  const syncPending = linked && (disabled || !current || current.state === 'syncing');
  const linkEntry = checkout.productLinks[storeKey];
  const links = linkEntry?.revision === revision ? linkEntry.links : [];
  const notAdded = transfer?.lines.filter(line => line.status !== 'ADDED') ?? [];
  const notOnlineCodes = new Set([
    ...(!linked && !verifyOnly ? links.filter(link => !link.availableOnline && !link.lookupFailed).map(link => checkoutBarcode(link.productCode)) : []),
    ...notAdded.filter(line => line.status === 'NOT_FOUND_ONLINE').map(line => checkoutBarcode(line.productCode))
  ].filter(Boolean));
  const notOnline = lines
    .filter(line => line.products.some(product => !product.isWeighted && notOnlineCodes.has(checkoutBarcode(product.productId.split(':').at(-1)))))
    .map(line => ({ itemId: line.itemId, product: line.product, reason: t.itemUnavailable }));
  const unconfirmedCodes = new Set(notAdded.filter(line => line.status !== 'NOT_FOUND_ONLINE')
    .map(line => checkoutBarcode(line.productCode)).filter(Boolean));
  const unconfirmedLines = lines
    .filter(line => line.products.some(product => !product.isWeighted && unconfirmedCodes.has(checkoutBarcode(product.productId.split(':').at(-1)))))
    .map(line => ({ itemId: line.itemId, product: line.product, reason: t.checkoutStockUnconfirmed }));
  const cartLinkLabel = fill(t.checkoutOpenCart, { store });

  async function run(kind: Working, action: () => Promise<void>) {
    setWorking(kind);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(localizedError(t, caught));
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

  return (
    <section aria-label={fill(t.checkoutTitle, { store })} className="space-y-2.5">
      {notOnline.length > 0 && (
        <div className="space-y-2 rounded-xl border border-gold/50 bg-gold-soft/60 p-3 text-xs">
          <p role="alert" className="flex items-start gap-1.5 font-semibold text-gold-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />{fill(t.notOnlineTitle, { store })}
          </p>
          <StoreSubstitutes key={revision} storeKey={storeKey} items={notOnline} cartItems={cartItems} revision={revision}
            busy={disabled} onEdit={onEdit} onAsk={onAsk} onlineOnly />
        </div>
      )}

      {!verifyOnly && (current?.state === 'choice' ? (
        <div className="space-y-2.5 rounded-xl border border-gold/50 bg-gold-soft/60 p-3 text-xs">
          <p role="alert" className="flex items-start gap-1.5 font-semibold text-gold-foreground">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />{fill(t.existingCartQuestion, { store, count: current.count })}
          </p>
          <p className="text-muted-foreground">{t.existingCartHelp}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => checkout.choose(storeKey, 'keep')}>{t.existingCartKeep}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => checkout.choose(storeKey, 'replace')}>{t.existingCartReplace}</Button>
          </div>
        </div>
      ) : statusLoading || syncPending ? (
        <Button className="min-h-11 w-full" disabled aria-busy>
          <Loader2 className="animate-spin" />{fill(t.checkoutWaitSync, { store })}
        </Button>
      ) : linked && confirmed ? (
        <Button asChild variant={notOnline.length || isSplit ? 'outline' : 'default'} className="min-h-11 w-full whitespace-normal text-center">
          <RetailerCartLink href={STORE_CART_URLS[retailer]} onClick={event => {
            if ((transfer?.validUntil ?? 0) <= Date.now()) {
              event.preventDefault();
              checkout.retry(storeKey);
            }
          }}><ExternalLink />{cartLinkLabel}</RetailerCartLink>
        </Button>
      ) : null)}

      {statusError && (
        <div role="alert" className="space-y-1 text-xs text-destructive">
          <p>{fill(t.checkoutStatusError, { store })}</p>
          <Button size="sm" variant="ghost" onClick={() => void checkout.refresh()}>{t.checkoutRetry}</Button>
        </div>
      )}

      {current?.state === 'failed' && (
        <div role="alert" className="space-y-1 text-xs text-destructive">
          <p>{fill(t.checkoutSyncFailed, { store, error: localizedError(t, current) })}</p>
          {linked && <Button size="sm" variant="ghost" disabled={busy} onClick={() => checkout.retry(storeKey)}>{t.checkoutRetry}</Button>}
        </div>
      )}

      {transfer && (
        <div role="status" className="space-y-0.5 px-1 text-xs text-muted-foreground">
          <p>{fill(t.checkoutResult, { added: transfer.added, total: transfer.requestedLines ?? transfer.lines.length, store })}</p>
          {notAdded.length > 0 && <p className="text-gold-foreground">{t.checkoutReviewItems}</p>}
          {unconfirmedLines.length > 0 && (
            <>
              <p className="text-gold-foreground">{t.checkoutStockUnconfirmed}</p>
              <StoreSubstitutes key={revision} storeKey={storeKey} items={unconfirmedLines} cartItems={cartItems} revision={revision}
                busy={disabled} onEdit={onEdit} onAsk={onAsk} onlineOnly />
            </>
          )}
          {linked && !confirmed && <Button size="sm" variant="ghost" disabled={busy} onClick={() => checkout.retry(storeKey)}>{t.checkoutRetry}</Button>}
          {transfer.removed > 0 && <p>{fill(t.checkoutRemoved, { count: transfer.removed })}</p>}
        </div>
      )}

      {canSignIn && (
        <details className={cn('group/account', linked && 'rounded-xl border border-border/70')}>
          <summary className={cn(
            'flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden',
            linked ? 'px-3 py-2.5 text-sm text-muted-foreground hover:text-foreground'
              : buttonVariants({ className: 'min-h-11 w-full justify-between whitespace-normal text-start' })
          )}>
            <span>{fill(linked ? t.checkoutAccount : t.checkoutLinkAccount, { store })}</span>
            <ChevronDown className="size-4 shrink-0 transition-transform group-open/account:rotate-180" aria-hidden />
          </summary>
          <div className={cn('space-y-2.5', linked ? 'px-3 pb-3' : 'mt-2 rounded-xl border border-border/70 p-3')}>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            {linked ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="flex min-w-0 items-center gap-1.5 font-medium">
                  <Link2 className="size-3.5 shrink-0 text-primary" />
                  <bdi className="break-all">{connection?.account ? fill(t.checkoutLinked, { account: connection.account }) : fill(t.checkoutLinkedNoName, { store })}</bdi>
                </span>
                <Button size="sm" variant="ghost" disabled={busy} onClick={unlink}>
                  {working === 'unlink' ? <Loader2 className="animate-spin" /> : <Unlink />}{t.checkoutUnlink}
                </Button>
              </div>
            ) : (
              <form className="space-y-2" onSubmit={event => {
                event.preventDefault();
                if (retailer === 'shufersal') void login();
                else if (codeSent) void verify();
                else void sendCode();
              }}>
                <label className="block space-y-1 text-xs font-medium">
                  <span>{fill(t.checkoutEmail, { store })}</span>
                  <Input type="email" inputMode="email" autoComplete="username" value={username}
                    disabled={busy || codeSent} onChange={event => setUsername(event.target.value)} />
                </label>
                {retailer === 'shufersal' && (
                  <label className="block space-y-1 text-xs font-medium">
                    <span>{t.checkoutPassword}</span>
                    <Input type="password" autoComplete="current-password" value={password} disabled={busy}
                      onChange={event => setPassword(event.target.value)} />
                  </label>
                )}
                {retailer === 'rami_levy' && !codeSent && <p className="text-xs text-muted-foreground">{t.checkoutRamiLevyHint}</p>}
                {retailer === 'rami_levy' && codeSent && (
                  <label className="block space-y-1 text-xs font-medium">
                    <span>{t.checkoutCodeLabel}</span>
                    <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} disabled={busy}
                      onChange={event => setCode(event.target.value.replace(/\D/gu, ''))} />
                    <button type="button" className="font-normal text-muted-foreground underline underline-offset-2" disabled={busy}
                      onClick={() => { setCodeSent(false); setCode(''); setError(null); }}>
                      {t.checkoutNewCode}
                    </button>
                  </label>
                )}
                <Button type="submit" className="w-full"
                  disabled={busy || !/^\S+@\S+\.\S+$/u.test(username.trim()) || (retailer === 'shufersal' && !password) || (codeSent && code.length < 4)}>
                  {working ? <Loader2 className="animate-spin" /> : codeSent ? <KeyRound /> : <LogIn />}
                  {retailer === 'shufersal' ? t.checkoutSignIn : codeSent ? t.checkoutVerify : t.checkoutSendCode}
                </Button>
                <p className="flex gap-1.5 text-xs leading-relaxed text-muted-foreground">
                  <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />{fill(t.checkoutPrivacy, { store })}
                </p>
              </form>
            )}
          </div>
        </details>
      )}

      {!verifyOnly && !statusLoading && (
        <div className={cn('flex flex-wrap items-center gap-1.5', !canSignIn && 'w-full')}>
          <Button type="button" size={canSignIn ? 'sm' : 'default'} variant={canSignIn ? 'ghost' : isSplit ? 'outline' : 'default'}
            className={cn('whitespace-normal', !canSignIn && 'min-h-11 w-full', manual && 'ring-2 ring-primary/35')}
            aria-pressed={manual} onClick={onToggleManual}>
            <ShoppingCart />{isSplit ? fill(t.checkoutManual, { store }) : t.linksTitle}
          </Button>
          {manual && !linked && (
            <Button asChild size="sm" variant="ghost" className="whitespace-normal">
              <RetailerCartLink href={STORE_CART_URLS[retailer]}><ExternalLink />{cartLinkLabel}</RetailerCartLink>
            </Button>
          )}
        </div>
      )}

    </section>
  );
}
