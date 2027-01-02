'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Check, ExternalLink, Loader2, Mic, MicOff, Search, Sparkles, Undo2, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { ProductPhoto } from '@/components/cart/product-photo';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, type CartEditHandler, type SubstituteList, type UiCartOperation } from '@/lib/client/api';
import { fill, formatIls, friendlyAmount } from '@/lib/client/format';
import { useSupplierProducts } from '@/lib/client/use-supplier-products';
import { MixedText } from '@/components/ui/mixed-text';
import { localizedError, localizedQuantity, localizedStore, useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';


// ---------------------------------------------------------------------------------------------
// Voice search: a short recording that the server transcribes with Gemini, told that customers
// speak Hebrew, English or Arabic. (The browser's own speech recognition guesses the language
// from the device and often wrote Hebrew as Spanish.) Recording stops after a short silence.

const SPEECH_LEVEL = 0.03;
const SILENCE_MS = 1_300;
const MAX_RECORDING_MS = 10_000;
const NOTHING_SAID_MS = 5_000;

type DictationState = 'idle' | 'recording' | 'transcribing';

function recordingType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type));
}

function useDictation(onText: (text: string, searchText: string) => void, context: string) {
  const t = useMessages();
  const [state, setState] = useState<DictationState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [supported, setSupported] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const contextRef = useRef(context);
  const onTextRef = useRef(onText);
  contextRef.current = context;
  onTextRef.current = onText;
  useEffect(() => {
    setSupported(typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined');
  }, []);
  useEffect(() => () => stopRef.current?.(), []);

  const start = async () => {
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      setError(t.substituteMicDenied);
      return;
    }
    const mimeType = recordingType();
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    let heard = false;
    let lastSound = Date.now();
    const started = Date.now();
    const audioContext = new AudioContext();
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 1024;
    audioContext.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const level = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
      const now = Date.now();
      if (level > SPEECH_LEVEL) { heard = true; lastSound = now; }
      if ((heard && now - lastSound > SILENCE_MS) || (!heard && now - started > NOTHING_SAID_MS) || now - started > MAX_RECORDING_MS) stop();
    }, 100);
    function stop() {
      window.clearInterval(timer);
      stopRef.current = null;
      if (recorder.state !== 'inactive') recorder.stop();
    }
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = async () => {
      stream.getTracks().forEach(track => track.stop());
      void audioContext.close().catch(() => {});
      const audio = new Blob(chunks, { type: (recorder.mimeType || mimeType || 'audio/webm').split(';')[0] });
      if (!heard || audio.size < 1_000) {
        setState('idle');
        setError(t.substituteHeardNothing);
        return;
      }
      setState('transcribing');
      try {
        const { text, searchText } = await api.transcribe(audio, contextRef.current, t.lang);
        if (text.trim()) onTextRef.current(text.trim(), searchText.trim());
        else setError(t.substituteHeardNothing);
      } catch (failure) {
        setError(localizedError(t, failure, t.substituteVoiceFailed));
      } finally {
        setState('idle');
      }
    };
    stopRef.current = stop;
    recorder.start();
    setState('recording');
  };

  const toggle = () => {
    if (state === 'recording') stopRef.current?.();
    else if (state === 'idle') void start();
  };
  return { supported, state, listening: state === 'recording', error, toggle };
}

// ---------------------------------------------------------------------------------------------

export interface SubstituteTarget {
  itemId: string;
  product: string;
  picked: boolean;
  originalProduct: string | null;
}

/**
 * Pick another product for one cart line: suggestions from the chosen store, or products that
 * match the customer's own words (typed or spoken). The assistant can also do it from the chat.
 */
export function SubstitutePicker({ target, revision, busy, onEdit, onSaved, onAsk, storeKey: initialStoreKey, lockStore = false, allowSkip = false, onlineOnly = false }: {
  target: SubstituteTarget;
  revision: number;
  busy: boolean;
  onEdit: CartEditHandler;
  onSaved: () => void;
  onAsk?: (text: string) => void;
  storeKey?: string;
  /** Only this store (finishing a basket at one store). */
  lockStore?: boolean;
  /** Offer "continue without this item". */
  allowSkip?: boolean;
  /** Only products the retailer's online store sells. */
  onlineOnly?: boolean;
}) {
  const t = useMessages();
  const radioName = useId();
  const [storeChoice, setStoreChoice] = useState(initialStoreKey);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SubstituteList | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const dictation = useDictation((text, searchText) => { setDraft(text); setQuery(searchText || text); }, target.originalProduct ?? target.product);

  useEffect(() => {
    // The server only answers for the cart it has: wait until the last edit is saved and priced.
    if (busy) return;
    let active = true;
    setLoading(true);
    setLoadFailed(false);
    api.storeSubstitutes(target.itemId, revision, { storeKey: storeChoice, q: query || undefined, onlineOnly }).then(next => {
      if (!active) return;
      setResult(next);
      setSelected(current => next.substitutes.some(option => option.id === current && !option.current) ? current : null);
    }).catch(() => {
      if (active) setLoadFailed(true);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [target.itemId, revision, storeChoice, query, onlineOnly, busy]);

  const listed = result?.substitutes ?? [];
  const supplier = useSupplierProducts(listed.map(option => option.id));
  // A substitute the store does not have now is no substitute.
  const options = listed.filter(option => option.current || supplier[option.id]?.offer?.stock !== 'outOfStock');
  // The website's names are nicer to read, but often leave out the brand: then several look the same.
  const siteName = (option: SubstituteList['substitutes'][number]) => supplier[option.id]?.name ?? option.name;
  const nameCounts = new Map<string, number>();
  for (const option of options) nameCounts.set(siteName(option), (nameCounts.get(siteName(option)) ?? 0) + 1);

  async function apply(operation: UiCartOperation) {
    if (busy || saving) return;
    setSaving(true);
    setSaveFailed(false);
    const saved = await onEdit(operation);
    setSaving(false);
    if (saved) onSaved();
    else setSaveFailed(true);
  }

  const askText = fill(t.substituteAskText, { product: target.product, wish: draft.trim() || '…' });
  const working = busy || saving;

  return (
    <>
      <div className="shrink-0 space-y-2.5 border-b border-border/70 px-4 py-3 sm:px-5">
        {!lockStore && result && result.stores.length > 1 && (
          <label className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">{t.substituteStore}</span>
            <select value={result.storeKey} disabled={working} onChange={event => setStoreChoice(event.target.value)}
              className="min-w-0 flex-1 rounded-xl border border-border bg-card px-3 py-2">
              {result.stores.map(store => <option key={store.storeKey} value={store.storeKey}>{localizedStore(t, store.storeName)}</option>)}
            </select>
          </label>
        )}
        <form className="flex items-center gap-2" onSubmit={event => { event.preventDefault(); setQuery(draft.trim()); }}>
          <Input
            value={draft}
            dir={draft ? 'auto' : undefined}
            onChange={event => setDraft(event.target.value)}
            placeholder={t.substituteSearchPlaceholder}
            aria-label={t.substituteSearchPlaceholder}
            className="h-10 flex-1"
          />
          {dictation.supported && (
            <Button type="button" size="icon" variant={dictation.listening ? 'default' : 'outline'} aria-pressed={dictation.listening}
              aria-label={dictation.listening ? t.substituteStopListening : t.substituteSpeak} title={t.substituteSpeak}
              disabled={dictation.state === 'transcribing'} onClick={dictation.toggle}>
              {dictation.state === 'transcribing' ? <Loader2 className="animate-spin" /> : dictation.listening ? <MicOff /> : <Mic />}
            </Button>
          )}
          <Button type="submit" size="icon" variant="outline" aria-label={t.substituteSearch}><Search /></Button>
        </form>
        {dictation.listening && <p role="status" className="text-xs text-primary">{t.substituteListening}</p>}
        {dictation.state === 'transcribing' && <p role="status" className="text-xs text-muted-foreground">{t.substituteTranscribing}</p>}
        {dictation.error && dictation.state === 'idle' && <p role="alert" className="text-xs text-destructive">{dictation.error}</p>}
        {query && (
          <button type="button" className="text-xs text-muted-foreground underline underline-offset-2" onClick={() => { setDraft(''); setQuery(''); }}>
            {t.substituteShowSuggestions}
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        {loadFailed && <p role="alert" className="text-sm text-muted-foreground">{t.substitutesUnavailable}</p>}
        {!loadFailed && loading && (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t.substitutesLoading}</p>
        )}
        {!loading && !loadFailed && options.length === 0 && (
          <p className="text-sm text-muted-foreground">{query ? fill(t.substituteNothingFound, { query: draft || query })
            : onlineOnly && result ? fill(t.noOnlineSubstitutes, { store: localizedStore(t, result.stores.find(store => store.storeKey === result.storeKey)?.storeName ?? '') })
              : t.noSubstitutes}</p>
        )}
        {!loading && options.length > 0 && (
          <fieldset className="grid gap-2 sm:grid-cols-2">
            <legend className="sr-only">{t.substituteTitle}</legend>
            {options.map(option => {
              const info = supplier[option.id];
              const name = nameCounts.get(siteName(option))! > 1 ? option.name : siteName(option);
              const unavailable = !onlineOnly && info?.offer?.stock === 'outOfStock';
              const onlinePrice = info?.offer?.priceIls;
              const packages = option.packageCount;
              const priced = onlinePrice != null && packages !== null;
              // With the same price per package, the total already has the sale on several packages.
              const total = priced && onlinePrice !== option.unitPriceIls ? Math.round(onlinePrice * 100) * packages / 100 : option.totalPriceIls;
              return (
                <label key={option.id} className={cn(
                  'flex min-w-0 items-start gap-3 rounded-2xl border bg-card p-2.5 focus-within:ring-2 focus-within:ring-ring/40',
                  option.current ? 'cursor-default border-dashed border-border' : 'cursor-pointer',
                  selected === option.id ? 'border-primary bg-accent/50' : !option.current && 'border-border hover:border-primary/40'
                )}>
                  <input type="radio" name={radioName} className="sr-only" checked={selected === option.id}
                    disabled={working || option.current || unavailable} onChange={() => setSelected(option.id)} />
                  <ProductPhoto productId={option.id} name={name} src={info?.imageUrl ?? undefined} className="size-16" />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 text-sm font-semibold"><bdi><MixedText text={name} /></bdi></span>
                    <span className="mt-1 block text-xs text-muted-foreground">{packages === null
                      ? <>≈ {localizedQuantity(t, friendlyAmount(option.packageLabel))}</>
                      : <>{packages} × {localizedQuantity(t, friendlyAmount(option.packageLabel))}</>}</span>
                    <span className="mt-0.5 block text-sm font-semibold tabular-nums">{formatIls(total, t.lang)}</span>
                    <span className="block text-[0.7rem] text-muted-foreground">{packages === null ? t.weighedEstimate : priced ? t.onlinePrice : t.catalogPrice}</span>
                    {unavailable && <span className="mt-1 block text-xs font-medium text-gold-foreground">{t.onlineOutOfStock}</span>}
                    {option.current && <span className="mt-1 inline-block rounded-full bg-muted px-2 py-0.5 text-[0.7rem] font-semibold">{t.substituteCurrent}</span>}
                    {option.unmetRequirements.length > 0 && (
                      <span className="mt-1 flex items-start gap-1 text-[0.7rem] text-gold-foreground">
                        <AlertTriangle className="mt-0.5 size-3 shrink-0" />{fill(t.substituteUnmet, { requirements: option.unmetRequirements.join(', ') })}
                      </span>
                    )}
                    {info?.url && (
                      <a href={info.url} target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()}
                        className="mt-1 inline-flex items-center gap-1 text-[0.7rem] text-primary hover:underline">
                        {t.substituteOnStoreSite}<ExternalLink className="size-3" />
                      </a>
                    )}
                  </span>
                  {selected === option.id && <Check className="size-4 shrink-0 text-primary" aria-hidden />}
                </label>
              );
            })}
          </fieldset>
        )}
        {onAsk && (
          <div className="mt-4 rounded-2xl bg-surface p-3 text-xs text-muted-foreground">
            <p>{t.substituteAskHint}</p>
            <Button size="sm" variant="ghost" className="mt-1.5 h-auto px-2 py-1.5 text-start whitespace-normal" disabled={working}
              onClick={() => { onAsk(askText); onSaved(); }}>
              <Sparkles className="shrink-0" /><bdi>{askText}</bdi>
            </Button>
          </div>
        )}
      </div>

      <footer className="shrink-0 space-y-2 border-t border-border/70 p-4 sm:p-5">
        {saveFailed && <p role="alert" className="text-sm text-destructive">{t.substituteSaveError}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {target.picked && (
            <Button variant="ghost" disabled={working} onClick={() => void apply({ op: 'reset_catalog_product', itemId: target.itemId })}>
              <Undo2 />{target.originalProduct ? fill(t.substituteResetNamed, { product: target.originalProduct }) : t.substituteReset}
            </Button>
          )}
          {allowSkip && (
            <Button variant="ghost" disabled={working} onClick={() => void apply({ op: 'remove_item', itemId: target.itemId })}>{t.skipMissingProduct}</Button>
          )}
          <Button disabled={!selected || working || (!onlineOnly && supplier[selected]?.offer?.stock === 'outOfStock')} onClick={() => selected && void apply({ op: 'replace_catalog_product', itemId: target.itemId, productId: selected })}>
            {saving && <Loader2 className="animate-spin" />}{t.confirmSubstitute}
          </Button>
        </div>
      </footer>
    </>
  );
}

/** The dialog frame shared by every substitute picker. */
export function SubstituteDialog({ open, onOpenChange, trigger, title, description, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactNode;
  title: string;
  description: React.ReactNode;
  children: React.ReactNode;
}) {
  const t = useMessages();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[60] flex max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] max-w-[44rem] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-3xl border bg-background shadow-lift outline-none">
          <header className="space-y-1 border-b border-border/70 p-4 pe-12 sm:p-5 sm:pe-14">
            <Dialog.Title className="font-display text-xl font-semibold">{title}</Dialog.Title>
            <Dialog.Description className="text-sm text-muted-foreground">{description}</Dialog.Description>
            <Dialog.Close asChild>
              <Button variant="ghost" size="icon-sm" className="absolute end-3 top-3" aria-label={t.cancel}><X /></Button>
            </Dialog.Close>
          </header>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The "Substitutes" button on a cart line. For a line the store is out of, only confirmed stock there. */
export function ItemSubstitutes({ target, revision, busy, onEdit, onAsk, storeKey, outOfStock = false }: {
  target: SubstituteTarget;
  revision: number;
  busy: boolean;
  onEdit: CartEditHandler;
  onAsk?: (text: string) => void;
  storeKey?: string;
  outOfStock?: boolean;
}) {
  const t = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <SubstituteDialog
      open={open}
      onOpenChange={setOpen}
      title={fill(t.substituteFor, { product: target.product })}
      description={t.substituteHelp}
      trigger={<Button variant="outline" disabled={busy}><Sparkles />{outOfStock ? t.chooseSubstitute : t.substitutes}</Button>}
    >
      {open && (
        <SubstitutePicker target={target} revision={revision} busy={busy} onEdit={onEdit} onAsk={onAsk} storeKey={storeKey}
          lockStore={outOfStock} onlineOnly={outOfStock} onSaved={() => setOpen(false)} />
      )}
    </SubstituteDialog>
  );
}
