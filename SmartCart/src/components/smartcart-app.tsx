'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Direction } from 'radix-ui';
import { AlertCircle, ChevronUp, CloudOff, HelpCircle, Loader2, RotateCcw, Scale, ShoppingBasket, TrendingDown, X } from 'lucide-react';
import { LogoMark } from '@/components/brand/logo-mark';
import { ThemeToggle } from '@/components/brand/theme-toggle';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { AgentActivity } from '@/components/chat/agent-activity';
import { ChatInput } from '@/components/chat/chat-input';
import { MessageBubble } from '@/components/chat/message-bubble';
import { Welcome } from '@/components/chat/welcome';
import { ChatBasketTransfer } from '@/components/cart/basket-transfer';
import { CartTabs } from '@/components/cart/cart-tabs';
import { ComparedStores } from '@/components/stores/store-picker';
import { api, ApiError, streamAgent, type ActivityStep, type ClientMessage, type UiCartOperation } from '@/lib/client/api';
import { CartEdits, type CartProblem } from '@/lib/client/cart-edits';
import { CheckoutSyncContext, useCheckoutSync } from '@/lib/client/checkout-sync';
import { count, fill, formatIls } from '@/lib/client/format';
import { VoiceSession, voiceSupported, type VoiceState } from '@/lib/client/voice-session';
import { conversationLanguage, detectLanguage, LANGUAGES, NATIVE_LANGUAGE_NAMES, parseLanguage, type Language } from '@/lib/i18n/language';
import { LocaleContext, localizedError, localizedStore } from '@/lib/i18n/locale';
import { messages as i18n, type Messages } from '@/lib/i18n/messages';
import { VoiceBar } from '@/components/chat/voice-bar';
import type { MealPhoto } from '@/lib/shared/meal-photo';
import { cn } from '@/lib/utils';

const FOLLOW_UP_ICONS = [TrendingDown, HelpCircle, Scale];
const LANGUAGE_STORAGE_KEY = 'smartcart-language';
let localIds = 0;
const localId = (prefix: string) => `${prefix}-${Date.now()}-${++localIds}`;

function cartProblemText(t: Messages, problem: CartProblem): string {
  if (problem.kind === 'conflict') return t.conflict;
  // An error of the browser itself means that no answer came from the server.
  const reason = problem.error instanceof Error && !(problem.error instanceof ApiError) ? t.connectionError : localizedError(t, problem.error);
  return problem.kind === 'notSaved' ? reason : fill(t.recalculationError, { error: reason });
}

export function SmartCartApp() {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [chat, setChat] = useState<ClientMessage[]>([]);
  const [preference, setPreference] = useState<Language | 'auto'>('auto');
  const [browserLanguage, setBrowserLanguage] = useState<Language>('en');
  const language = preference === 'auto' ? conversationLanguage(chat) ?? browserLanguage : preference;
  const t = i18n[language];
  const [edits] = useState(() => new CartEdits(api));
  const { cart, settled, updating, waiting } = useSyncExternalStore(edits.subscribe, edits.getState, edits.getState);
  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState<ActivityStep[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const [caption, setCaption] = useState({ user: '', assistant: '' });
  const busy = running || waiting;
  const checkout = useCheckoutSync(settled, running || updating || phase !== 'ready');
  const abortRef = useRef<AbortController | null>(null);
  const lastPhoto = useRef<{ id: string; photo: MealPhoto } | null>(null);
  const runningRef = useRef(false);
  const voiceRef = useRef<VoiceSession | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const load = useCallback(async () => {
    setPhase('loading');
    try {
      const data = await api.getSession().catch(error => {
        if (error instanceof ApiError && error.status === 401) return api.createSession();
        throw error;
      });
      setChat(data.session.messages);
      edits.adopt(data.cart);
      setPhase('ready');
    } catch (error) {
      setPhase('error');
    }
  }, [edits]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { edits.onProblem = problem => setNotice(cartProblemText(t, problem)); }, [edits, t]);
  useEffect(() => {
    setBrowserLanguage(parseLanguage(navigator.language) ?? 'en');
    try { setPreference(parseLanguage(localStorage.getItem(LANGUAGE_STORAGE_KEY)) ?? 'auto'); } catch { /* Browser storage can be disabled. */ }
  }, []);
  useEffect(() => {
    document.documentElement.lang = t.lang;
    document.documentElement.dir = t.dir;
    document.title = `${t.appName} · ${t.tagline}`;
  }, [t]);

  function changeLanguage(value: string) {
    const next = parseLanguage(value) ?? 'auto';
    setPreference(next);
    setNotice(null);
    try { localStorage.setItem(LANGUAGE_STORAGE_KEY, next); } catch { /* The selection still works for this visit. */ }
  }

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    // The welcome screen starts at the top; a conversation follows the newest message.
    if (!chat.length && !running) element.scrollTo({ top: 0 });
    else element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
  }, [chat, steps, running]);

  /** Run the agent for one message. Resolves with the answer text (used by voice to speak it). */
  const runAgent = useCallback(async (text: string, via?: 'voice', heardLanguage?: Language, voiceId?: string, photo?: MealPhoto, replyTo?: string): Promise<string> => {
    if (!text.trim()) return '';
    const replyLanguage = preference === 'auto' ? heardLanguage ?? detectLanguage(text) ?? language : language;
    const replyCopy = i18n[replyLanguage];
    if (runningRef.current) return replyCopy.voiceBusy;
    runningRef.current = true;
    setNotice(null);
    const userId = localId('user');
    lastPhoto.current = photo ? { id: userId, photo } : null;
    setChat(current => [...current, { id: userId, role: 'user', content: text, kind: 'text', ...(via ? { via } : {}),
      ...(photo ? { hasPhoto: true } : {}), createdAt: new Date().toISOString() }]);
    setRunning(true);
    setSteps([]);
    const controller = new AbortController();
    abortRef.current = controller;
    let finished = false;
    let answer = '';
    try {
      // The assistant works on the saved cart, so the last edits are saved first.
      await edits.pause();
      controller.signal.throwIfAborted();
      await streamAgent(text, event => {
        switch (event.type) {
          case 'agent.started':
            // Show exactly what the agent acted on (voice requests get digits and %).
            setChat(current => current.map(message => message.id === userId ? { ...message, content: event.userText } : message));
            break;
          case 'tool.started':
            setSteps(current => [...current, { callId: event.callId, tool: event.tool, label: event.label, status: 'running' }]);
            break;
          case 'tool.progress':
            setSteps(current => current.map(step => step.callId === event.callId
              ? { ...step, message: event.message, processed: event.processed, total: event.total } : step));
            break;
          case 'tool.completed':
            setSteps(current => current.map(step => step.callId === event.callId ? { ...step, status: event.status } : step));
            break;
          case 'cart.updated':
            edits.adopt(event.cart);
            break;
          case 'agent.completed':
            finished = true;
            answer = event.message.content;
            setChat(current => [...current, { ...event.message, role: 'assistant', createdAt: new Date().toISOString() }]);
            break;
          case 'agent.failed':
            finished = true;
            answer = localizedError(replyCopy, event.error);
            setChat(current => [...current, { id: localId('error'), role: 'assistant', kind: 'error', content: answer, createdAt: new Date().toISOString() }]);
            break;
        }
      }, controller.signal, via, replyLanguage, voiceId, photo, replyTo);
      if (!finished) throw new Error(replyCopy.connectionError);
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = localizedError(replyCopy, error, replyCopy.connectionError);
        answer = message;
        setChat(current => [...current, { id: localId('error'), role: 'assistant', kind: 'error', content: message, createdAt: new Date().toISOString() }]);
      }
      api.getCart().then(data => edits.adopt(data.cart)).catch(() => {});
    } finally {
      edits.resume();
      abortRef.current = null;
      runningRef.current = false;
      setRunning(false);
      setSteps([]);
    }
    return answer;
  }, [edits, language, preference]);

  const send = useCallback((text: string, photo?: MealPhoto) => { void runAgent(text, undefined, undefined, undefined, photo); }, [runAgent]);
  /** Submitted answers quote product names, so they carry the language the question was asked in. */
  const answerForm = useCallback((text: string, language: Language, replyTo: string) => {
    void runAgent(text, undefined, language, undefined, undefined, replyTo);
  }, [runAgent]);
  /** A request from the cart (for example a substitute described in words) goes to the assistant. */
  const askFromCart = useCallback((text: string) => { setSheetOpen(false); send(text); }, [send]);
  const stop = () => abortRef.current?.abort();

  const toggleVoice = useCallback(async () => {
    if (voiceRef.current) {
      await voiceRef.current.stop();
      voiceRef.current = null;
      return;
    }
    if (!voiceSupported()) {
      setNotice(t.voiceUnsupported);
      return;
    }
    setNotice(null);
    setCaption({ user: '', assistant: '' });
    const session = new VoiceSession({
      onState: state => {
        setVoiceState(state);
        if (state === 'idle' && voiceRef.current === session) voiceRef.current = null;
      },
      onCaption: setCaption,
      onToolRequest: (request, language, voiceId) => runAgent(request, 'voice', language, voiceId),
      onExchangeComplete: ({ userText, assistantText, usedTool }) => {
        // Exchanges that reached the agent are already in the chat (request and verified answer).
        if (usedTool) return;
        const now = new Date().toISOString();
        setChat(current => [
          ...current,
          { id: localId('voice-user'), role: 'user', content: userText, kind: 'text', via: 'voice', createdAt: now },
          { id: localId('voice-reply'), role: 'assistant', content: assistantText, kind: 'text', createdAt: now }
        ]);
      },
      onError: message => setNotice(localizedError(t, { message }))
    }, preference === 'auto' ? undefined : preference);
    voiceRef.current = session;
    await session.start();
  }, [preference, runAgent, t]);

  useEffect(() => () => { void voiceRef.current?.stop(); }, []);

  const editCart = useCallback((operation: UiCartOperation) => {
    setNotice(null);
    return edits.edit(operation);
  }, [edits]);

  const newSession = async () => {
    if (running) return;
    if ((chat.length > 0 || (cart?.items.length ?? 0) > 0) && !window.confirm(t.newChatConfirm)) return;
    try {
      await edits.pause();
      const data = await api.createSession();
      checkout.reset();
      setChat(data.session.messages);
      edits.restart(data.cart);
      setNotice(null);
    } catch (error) {
      edits.resume();
      setNotice(localizedError(t, error, t.connectionError));
    }
  };

  const itemCount = cart?.items.length ?? 0;
  const pricedBasket = cart?.basket ?? cart?.partialBasket;
  // The transfer button always moves the current cart, so only the latest offer shows it.
  const transferId = chat.findLast(message => message.attachment?.type === 'basketTransfer')?.id;
  // The latest failed answer offers "Try again" with the customer's last message.
  const lastMessage = chat.at(-1);
  const retryMessage = lastMessage?.kind === 'error' ? chat.findLast(message => message.role === 'user') : undefined;
  const retryPhoto = retryMessage?.id === lastPhoto.current?.id ? lastPhoto.current?.photo : undefined;
  const retry = retryMessage && (!retryMessage.hasPhoto || retryPhoto) ? () => send(retryMessage.content, retryPhoto) : undefined;
  const noticeBox = notice && phase === 'ready' && (
    <div role="alert" className="flex items-start gap-2.5 rounded-2xl border border-warning/35 bg-warning-soft px-3.5 py-2.5 text-sm animate-in fade-in slide-in-from-bottom-1">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-gold-foreground" /><span className="flex-1">{notice}</span>
      <button type="button" aria-label={t.dismiss} onClick={() => setNotice(null)} className="rounded-full p-0.5 text-muted-foreground transition hover:bg-black/5 hover:text-foreground"><X className="size-4" /></button>
    </div>
  );

  return (
    <LocaleContext.Provider value={language}><Direction.Provider dir={t.dir}>
      <div className="flex h-dvh flex-col">
        <header className="glass relative z-30 flex h-[4.5rem] shrink-0 items-center justify-between gap-3 px-4 sm:px-8">
          <span aria-hidden className="hairline-glow absolute inset-x-0 bottom-0 h-px" />
          <div className="flex min-w-0 items-center gap-3">
            <LogoMark className="size-11" />
            <p dir="ltr" className="flex max-[480px]:hidden items-baseline gap-1.5 font-display text-[1.4rem] leading-none font-bold tracking-tight rtl:justify-end">{t.appName}<span className="text-[0.62rem] font-semibold tracking-[0.2em] text-primary uppercase">Agent</span></p>
          </div>
          <div className="flex items-center gap-1.5">
            <select aria-label={t.languageLabel} value={preference} onChange={event => changeLanguage(event.target.value)}
              className="max-w-28 rounded-xl border border-border/70 bg-card/70 px-1.5 py-2 text-xs transition hover:border-primary/45 sm:max-w-none sm:px-2">
              <option value="auto">{t.languageAuto}</option>
              {LANGUAGES.map(code => <option key={code} value={code} lang={code}>{NATIVE_LANGUAGE_NAMES[code]}</option>)}
            </select>
            <ThemeToggle />
            <Button variant="outline" size="sm" onClick={newSession} disabled={running || phase !== 'ready'}><RotateCcw />{t.newChat}</Button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1">
          <main className="flex min-w-0 flex-1 flex-col">
            <div ref={scrollRef} className="scrollbar-thin flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-4xl space-y-7 px-4 py-8 sm:px-8">
                {phase === 'loading' && (
                  <div className="flex flex-col items-center gap-4 py-24 text-sm text-muted-foreground">
                    <LogoMark className="float-soft size-16" />
                    <span className="flex items-center gap-2"><Loader2 className="size-4 animate-spin" />{t.loading}</span>
                  </div>
                )}
                {phase === 'error' && (
                  <div className="mx-auto mt-16 flex max-w-md flex-col items-center gap-4 rounded-3xl border border-border/70 bg-card p-8 text-center shadow-soft">
                    <span className="flex size-14 items-center justify-center rounded-full bg-warning-soft text-gold-foreground"><CloudOff className="size-6" /></span>
                    <div className="space-y-1.5">
                      <p className="font-display text-xl font-semibold">{t.connectionErrorTitle}</p>
                      <p className="text-sm leading-relaxed text-muted-foreground">{notice ?? t.connectionError}</p>
                    </div>
                    <Button onClick={() => void load()}><RotateCcw />{t.tryAgain}</Button>
                  </div>
                )}
                {phase === 'ready' && chat.length === 0 && !running && (
                  <Welcome onPick={send} onVoice={() => void toggleVoice()} disabled={running}
                    stores={cart && <ComparedStores storeKeys={cart.storeKeys} busy={busy} onEdit={editCart} />} />
                )}
                {chat.map((message, index) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    transfer={cart && message.id === transferId
                      ? <ChatBasketTransfer cart={cart} busy={running || updating} onEdit={editCart} onAsk={askFromCart} /> : undefined}
                    onOption={text => void runAgent(text, undefined, undefined, undefined, undefined, message.id)}
                    onForm={index === chat.length - 1 ? (text, language) => answerForm(text, language, message.id) : undefined}
                    disabled={running}
                    onRetry={index === chat.length - 1 ? retry : undefined}
                  />
                ))}
                {running && <AgentActivity steps={steps} />}
              </div>
            </div>

            <div className="shrink-0 bg-linear-to-t from-background via-background/95 to-transparent pt-2">
              <div className="mx-auto w-full max-w-4xl space-y-3 px-4 pb-3 sm:px-8 sm:pb-5">
                {noticeBox}
                {itemCount > 0 && !running && (
                  <div className="scrollbar-thin -mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5">
                    {t.followUps.map((text, index) => {
                      const Icon = FOLLOW_UP_ICONS[index] ?? HelpCircle;
                      return (
                        <button
                          key={text}
                          type="button"
                          // The button text is English UI copy; reply in the language the customer has been using.
                          onClick={() => void runAgent(text, undefined, language)}
                          className="inline-flex shrink-0 items-center gap-2 rounded-full border border-border/80 bg-card/80 px-4 py-2 text-sm font-semibold shadow-soft transition hover:-translate-y-px hover:border-primary/50 hover:text-primary hover:shadow-glow-primary"
                        >
                          <Icon className="size-4 text-primary" />{text}
                        </button>
                      );
                    })}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => setSheetOpen(true)}
                  className="flex w-full items-center gap-3 rounded-2xl border border-border/80 bg-card px-3.5 py-2.5 text-start shadow-soft transition hover:border-primary/30 lg:hidden"
                >
                  <span className="relative flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                    <ShoppingBasket className="size-[1.15rem]" />
                    {itemCount > 0 && (
                      <span className="absolute -end-1.5 -top-1.5 flex min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[0.7rem] leading-5 font-bold text-primary-foreground">{itemCount}</span>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-base font-semibold">{t.mobileCart}</span>
                    <span className="block truncate text-sm text-muted-foreground">
                      {!itemCount ? t.emptyCartTitle : [
                        cart?.partialBasket ? fill(t.someProducts, { count: cart.partialBasket.lineCount, total: cart.partialBasket.listCount }) : count(itemCount, t.item, t.items),
                        ...(pricedBasket ? [localizedStore(t, pricedBasket.storeName)] : [])
                      ].join(' · ')}
                    </span>
                  </span>
                  <span className={cn('text-base font-semibold tabular-nums transition-opacity', updating && 'opacity-45')}>
                    {pricedBasket ? formatIls(pricedBasket.totalPriceIls, t.lang)
                      : cart?.status === 'NEEDS_CALCULATION' ? <span className="text-sm text-gold-foreground">{updating ? t.updatingPrices : t.pricesNeeded}</span> : null}
                  </span>
                  <ChevronUp className="size-4 shrink-0 text-muted-foreground" />
                </button>
                {voiceState !== 'idle' && <VoiceBar state={voiceState} caption={caption} onStop={() => void toggleVoice()} />}
                <ChatInput
                  onSend={send}
                  onStop={stop}
                  running={running}
                  disabled={phase !== 'ready'}
                  voiceActive={voiceState !== 'idle'}
                  onVoice={() => void toggleVoice()}
                />
              </div>
            </div>
          </main>

          <aside className="glass hidden w-[27rem] shrink-0 flex-col border-s border-border/60 lg:flex xl:w-[31rem]" aria-label={t.cartTitle}>
            <CheckoutSyncContext.Provider value={checkout}>
              <CartTabs cart={cart} busy={busy} updating={updating} onEdit={editCart} onAsk={askFromCart} />
            </CheckoutSyncContext.Provider>
          </aside>
        </div>

        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          <SheetContent className="lg:hidden">
            <SheetTitle className="sr-only">{t.cartTitle}</SheetTitle>
            <SheetDescription className="sr-only">{t.storesIntro}</SheetDescription>
            <CheckoutSyncContext.Provider value={checkout}>
              <div className="flex min-h-0 flex-1 flex-col"><CartTabs cart={cart} busy={busy} updating={updating} onEdit={editCart} onAsk={askFromCart} /></div>
            </CheckoutSyncContext.Provider>
            {noticeBox && <div className="shrink-0 px-4 pb-4">{noticeBox}</div>}
          </SheetContent>
        </Sheet>
      </div>
    </Direction.Provider></LocaleContext.Provider>
  );
}
