'use client';

import { ExternalLink, Loader2, ShoppingCart, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { RetailerCartLink } from '@/components/cart/retailer-cart-link';
import { ItemSubstitutes } from '@/components/cart/substitute-picker';
import { StoreSubstitutes } from '@/components/stores/store-substitutes';
import { Button } from '@/components/ui/button';
import type { BasketStockIssue, WizStoreHandoff } from '@/lib/checkout/wizstore-handoff';
import { api, type CartEditHandler, type CartView } from '@/lib/client/api';
import { changesByHand, movedBefore, rememberMove, useLastMove, type ChangeByHand, type MovedProduct } from '@/lib/client/basket-moves';
import { useCheckoutConfirmation } from '@/lib/client/checkout-sync';
import { fill } from '@/lib/client/format';
import { useSupplierProducts } from '@/lib/client/use-supplier-products';
import { localizedError, useMessages } from '@/lib/i18n/locale';

// Problems found by the last live check, kept while the customer fixes them one by one: each fix
// changes the cart, which remounts this component.
const ISSUE_TTL_MS = 3 * 60_000;
const foundIssues = new Map<string, { status: BasketStockIssue['status']; packages: number; until: number }>();

type Line = NonNullable<CartView['basket']>['lines'][number];
const issueKey = (storeKey: string, productId: string) => `${storeKey}|${productId}`;
const packagesOf = (lines: Line[], productId: string) => lines.flatMap(line => line.products)
  .filter(product => product.productId === productId).reduce((sum, product) => sum + product.packageCount, 0);

function rememberIssues(storeKey: string, lines: Line[], issues: BasketStockIssue[]) {
  for (const product of lines.flatMap(line => line.products)) foundIssues.delete(issueKey(storeKey, product.productId));
  for (const { productId, status } of issues) {
    foundIssues.set(issueKey(storeKey, productId), { status, packages: packagesOf(lines, productId), until: Date.now() + ISSUE_TTL_MS });
  }
}

function rememberedIssue(storeKey: string, lines: Line[], productId: string): BasketStockIssue['status'] | null {
  const issue = foundIssues.get(issueKey(storeKey, productId));
  if (!issue || issue.until <= Date.now()) return null;
  return issue.status === 'outOfStock' || packagesOf(lines, productId) >= issue.packages ? issue.status : null;
}

/** A blank tab opened inside the click, because browsers block tabs opened after waiting for the server. */
function openWaitingTab(text: string): Window | null {
  const tab = window.open('', '_blank');
  if (!tab) return null;
  try {
    tab.opener = null;
    tab.document.title = 'SmartCart';
    tab.document.body.style.cssText = 'font:18px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0';
    tab.document.body.dir = document.documentElement.dir;
    tab.document.body.textContent = text;
  } catch { /* The text is only a courtesy while the basket is prepared. */ }
  return tab;
}

/** Move the basket to the retailer in one click, once everything in it is available there. */
export function BasketLinkCheckout({ storeKey, store, revision, editUrl, available, reviewList, reviewStockAtRetailer, disabled, lines, cartItems, onEdit, onAsk }: {
  storeKey: string;
  store: string;
  revision: number;
  /** The retailer's own cart page, where the customer can empty it. */
  editUrl: string;
  available: boolean;
  reviewList?: boolean;
  reviewStockAtRetailer?: true;
  disabled: boolean;
  lines: Line[];
  cartItems: CartView['items'];
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
}) {
  const t = useMessages();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<WizStoreHandoff | null>(null);
  const [blockedTab, setBlockedTab] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set while the customer decides what happens to the cart that is already at the retailer.
  const [asking, setAsking] = useState(false);
  // What the prepared link puts in the retailer's cart, remembered once the link is opened.
  const [prepared, setPrepared] = useState<MovedProduct[]>([]);
  // The changes the customer was told to make at the store, still listed after its page opened.
  const [told, setTold] = useState<ChangeByHand[]>([]);
  const supplier = useSupplierProducts(lines.flatMap(line => line.products.map(product => product.productId)));
  const retailer = storeKey.split(':')[0];
  const isRamiLevy = retailer === 'rami_levy';
  const lastMove = useLastMove(retailer);
  const fresh = useCheckoutConfirmation(result?.validUntil);
  if (!available) return null;

  const issues = lines.flatMap(line => line.products.flatMap(product => {
    const status = supplier[product.productId]?.offer?.stock === 'outOfStock' ? 'outOfStock' as const
      : rememberedIssue(storeKey, lines, product.productId);
    return status ? [{ line, product, status }] : [];
  }));
  const basketProducts: MovedProduct[] = lines.flatMap(line => line.products)
    .map(({ productId, packageCount, name }) => ({ productId, packageCount, name }));
  const earlier = movedBefore(lastMove, basketProducts);
  // Shufersal skips products that are already in its cart, so the whole basket can always be sent again.
  const byHand = reviewList ? changesByHand(lastMove, basketProducts) : [];
  // Rami Levy's link replaces the whole cart, so there the answer only matters when an earlier basket had
  // other products. Every other link adds the whole basket once more.
  const mustAsk = isRamiLevy ? earlier.length > 0 : reviewList ? byHand.length > 0 : lastMove !== null;
  const omitted = result?.addManually ?? [];
  const omittedLines = lines.filter(line => line.products.some(product => omitted.some(item =>
    item.includes(product.name) || item.includes(product.productId.split(':').at(-1) ?? product.name))));
  const moved = Boolean(result?.url);
  // Only when the browser blocked the new tab: a plain link, while the stock check is still recent.
  const linkUrl = blockedTab && result?.url && (!result.validUntil || fresh) ? result.url : null;
  const substituteLines = omittedLines.length ? omittedLines : isRamiLevy && moved ? lines : [];

  /** Send the whole basket. `keep` adds the products of an earlier Rami Levy basket, which its link would drop. */
  async function transfer(keep: MovedProduct[] = []) {
    const tab = openWaitingTab(t.basketLinkPreparing);
    if (byHand.length) setTold(byHand);
    setBusy(true);
    setError(null);
    setResult(null);
    setBlockedTab(false);
    setAsking(false);
    try {
      const answer = await api.prepareBasketLink(revision, storeKey, {
        reviewStockAtRetailer,
        ...(keep.length && { keep: keep.map(({ productId, packageCount }) => ({ productId, packageCount })) })
      });
      const notKept = keep.filter(product => answer.notKept?.includes(product.productId));
      const handoff = { ...answer, addManually: [...answer.addManually, ...notKept.map(product => product.name)] };
      const inCart = [...basketProducts, ...keep.filter(product => !notKept.includes(product))];
      rememberIssues(storeKey, lines, handoff.stockIssues ?? []);
      setResult(handoff);
      setPrepared(inCart);
      if (!handoff.url) {
        tab?.close();
        if (!handoff.stockIssues?.length && !handoff.addManually.length) setError(t.basketLinkError);
      } else if (tab && !tab.closed) {
        tab.location.replace(handoff.url);
        rememberMove(retailer, inCart);
      } else {
        setBlockedTab(true);
      }
    } catch (cause) {
      tab?.close();
      setError(localizedError(t, cause, t.basketLinkError));
    } finally {
      setBusy(false);
    }
  }

  const warning = isRamiLevy && !mustAsk ? t.basketLinkReplacesCart : null;
  const transferHelp = isRamiLevy ? (moved ? null : fill(t.ramiLevySetupHelp, { carts: t.retailerCarts })) :
    reviewList ? t.basketLinkReviewHelp : reviewStockAtRetailer ? t.basketLinkRetailerStockHelp : null;

  const question = fill(isRamiLevy ? t.basketLinkMovedQuestion : reviewList ? t.basketLinkChangeThere : t.basketLinkMovedEarlier, { store });
  // A website cannot take products out of a cart on another site, so these are named one by one.
  const changesThere = (changes: ChangeByHand[]) => (
    <>
      <ul className="list-disc ps-5">
        {changes.map(({ productId, name, from, to }) => (
          <li key={productId}><bdi>{name}</bdi> · {to ? fill(t.basketLinkChangeTo, { from, to }) : t.basketLinkTakeOut}</li>
        ))}
      </ul>
      {changes.length > 3 && <p>{t.basketLinkStartOver}</p>}
    </>
  );

  return (
    <section className="space-y-2.5" aria-label={store}>
      {issues.length > 0 && (
        <div role="status" className="space-y-2 rounded-2xl bg-warning-soft p-3 text-sm">
          <p className="font-medium">{fill(t.basketLinkResolveStock, { store })}</p>
          <ul className="space-y-2">
            {issues.map(({ line, product, status }) => {
              const cartItem = cartItems.find(entry => entry.id === line.itemId);
              return (
                <li key={`${line.itemId}:${product.productId}`} className="flex flex-wrap items-center gap-2 rounded-xl bg-card p-2.5">
                  <span className="min-w-40 flex-1">
                    <span className="block font-semibold"><bdi>{supplier[product.productId]?.name ?? product.name}</bdi></span>
                    <span className="text-xs text-gold-foreground">{status === 'outOfStock' ? t.onlineOutOfStock : t.checkoutQuantityUnavailable}</span>
                  </span>
                  <ItemSubstitutes outOfStock storeKey={storeKey} revision={revision} busy={disabled || busy} onEdit={onEdit} onAsk={onAsk}
                    target={{ itemId: line.itemId, product: line.product, picked: Boolean(cartItem?.picked), originalProduct: cartItem?.originalProduct ?? null }} />
                  <Button size="sm" variant="ghost" disabled={disabled || busy} onClick={() => void onEdit({ op: 'remove_item', itemId: line.itemId })}>
                    <Trash2 />{t.remove}
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {transferHelp && <p className="text-sm text-muted-foreground">{transferHelp}</p>}
      {asking ? (
        <div role="group" aria-label={question} className="space-y-2.5 rounded-xl border border-gold/50 bg-gold-soft/60 p-3 text-xs">
          <p role="alert" className="text-sm font-semibold text-gold-foreground">{question}</p>
          {isRamiLevy ? (
            <>
              <p>{t.basketLinkKeepsMoved}</p>
              <ul className="list-disc ps-5">{earlier.map(product => <li key={product.productId}><bdi>{product.name}</bdi></li>)}</ul>
              <p>{t.basketLinkOwnItemsLost}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" className="min-h-11" autoFocus disabled={busy || disabled} onClick={() => void transfer(earlier)}>{t.basketLinkAdd}</Button>
                <Button size="sm" variant="outline" className="min-h-11" disabled={busy || disabled} onClick={() => void transfer()}>{t.basketLinkReplace}</Button>
                <Button size="sm" variant="ghost" className="min-h-11" onClick={() => setAsking(false)}>{t.cancel}</Button>
              </div>
            </>
          ) : reviewList ? (
            <>
              {changesThere(byHand)}
              <p>{t.basketLinkOnlyAdds}</p>
              <Button className="h-auto min-h-11 w-full py-2 whitespace-normal" autoFocus disabled={busy || disabled} aria-description={t.opensInTab}
                onClick={() => void transfer()}><ExternalLink />{fill(t.basketLinkOpenList, { store })}</Button>
              <Button size="sm" variant="ghost" className="min-h-11" onClick={() => setAsking(false)}>{t.cancel}</Button>
            </>
          ) : (
            <>
              <p>{t.basketLinkAddsItems}</p>
              <Button className="h-auto min-h-11 w-full py-2 whitespace-normal" autoFocus disabled={busy || disabled} aria-description={t.opensInTab}
                onClick={() => void transfer()}><ShoppingCart />{fill(t.basketLinkTransfer, { store })}</Button>
              <Button asChild variant="outline" className="h-auto min-h-11 w-full py-2 whitespace-normal">
                <RetailerCartLink href={editUrl}><ExternalLink />{fill(t.checkoutOpenCart, { store })}</RetailerCartLink>
              </Button>
              <Button size="sm" variant="ghost" className="min-h-11" onClick={() => setAsking(false)}>{t.cancel}</Button>
            </>
          )}
        </div>
      ) : (
        <Button type="button" className="h-auto min-h-11 w-full py-2 whitespace-normal" variant={issues.length ? 'outline' : 'default'}
          disabled={busy || disabled} aria-description={mustAsk ? undefined : t.opensInTab}
          onClick={() => mustAsk ? setAsking(true) : void transfer()}>
          {busy ? <Loader2 className="animate-spin" /> : <ShoppingCart />}
          {busy ? t.basketLinkPreparing : fill(t.basketLinkTransfer, { store })}
        </Button>
      )}
      {!asking && moved && told.length > 0 && (
        <div className="space-y-2.5 rounded-xl border border-gold/50 bg-gold-soft/60 p-3 text-xs">
          <p className="font-medium">{question}</p>
          {changesThere(told)}
        </div>
      )}
      {warning && <p className="text-sm text-gold-foreground">{warning}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {linkUrl && (
        <div className="space-y-2 text-xs">
          <p role="alert">{t.basketLinkPopupBlocked}</p>
          <Button asChild className="h-auto min-h-11 w-full py-2 whitespace-normal">
            <RetailerCartLink href={disabled ? undefined : linkUrl} aria-disabled={disabled} onClick={() => rememberMove(retailer, prepared)}>
              <ExternalLink />{fill(reviewList ? t.basketLinkOpenList : t.checkoutOpenCart, { store })}
            </RetailerCartLink>
          </Button>
        </div>
      )}
      {omitted.length > 0 && (
        <div className="text-xs text-muted-foreground">
          <p>{t.basketLinkAddManually}</p>
          <ul className="list-disc ps-5">{omitted.map(item => <li key={item}><bdi>{item}</bdi></li>)}</ul>
        </div>
      )}
      {substituteLines.length > 0 && (
        <div className="space-y-2 text-xs text-muted-foreground">
          {isRamiLevy && moved && <p>{t.ramiLevyEmptyCartHelp}</p>}
          <StoreSubstitutes storeKey={storeKey} revision={revision} busy={disabled || busy} cartItems={cartItems}
            onEdit={onEdit} onAsk={onAsk} onlineOnly items={substituteLines.map(line => ({
              itemId: line.itemId, product: line.product, reason: t.itemUnavailable
            }))} />
        </div>
      )}
    </section>
  );
}
