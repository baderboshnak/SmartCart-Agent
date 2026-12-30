'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowUp, ImagePlus, Loader2, Mic, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';
import { prepareMealPhoto } from '@/lib/client/meal-photo';
import { PHOTO_TYPES, type MealPhoto } from '@/lib/shared/meal-photo';

const MAX_LENGTH = 2000;

export function ChatInput({ onSend, onStop, running, disabled, voiceActive, onVoice }: {
  onSend: (text: string, photo?: MealPhoto) => void;
  onStop: () => void;
  running: boolean;
  disabled?: boolean;
  voiceActive?: boolean;
  onVoice?: () => void;
}) {
  const t = useMessages();
  const [value, setValue] = useState('');
  const [photo, setPhoto] = useState<MealPhoto>();
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  }, [value]);

  const submit = () => {
    const text = value.trim();
    if ((!text && !photo) || running || disabled || photoBusy) return;
    onSend(text || t.photoDefaultRequest, photo);
    setValue('');
    setPhoto(undefined);
    setPhotoError(false);
  };

  return (
    <div className="space-y-2">
      {photo && (
        <div className="flex w-fit items-center gap-2 rounded-2xl border border-border bg-card p-2 text-xs">
          {/* The preview is a customer file constrained to a known raster MIME type. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`data:${photo.mimeType};base64,${photo.data}`} alt={t.photoAttached} className="size-14 rounded-xl object-cover" />
          <span>{t.photoAttached}</span>
          <Button type="button" size="icon" variant="ghost" aria-label={t.photoRemove} onClick={() => setPhoto(undefined)}><X /></Button>
        </div>
      )}
      {photoError && <p role="alert" className="text-xs text-destructive">{t.photoInvalid}</p>}
    <form
      className="glass flex items-end gap-2 rounded-[2rem] border border-primary/40 p-2 ps-5 shadow-lift transition focus-within:border-primary/70 focus-within:shadow-glow-primary"
      onSubmit={event => {
        event.preventDefault();
        submit();
      }}
    >
      <input ref={photoInput} type="file" accept={PHOTO_TYPES.join(',')} className="hidden" aria-label={t.photoAttach}
        onChange={async event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setPhotoBusy(true);
          setPhotoError(false);
          try {
            setPhoto(await prepareMealPhoto(file));
          } catch {
            setPhotoError(true);
          } finally {
            setPhotoBusy(false);
          }
        }} />
      <label htmlFor="chat-input" className="sr-only">{t.inputLabel}</label>
      <textarea
        id="chat-input"
        ref={ref}
        dir={value ? 'auto' : undefined}
        rows={1}
        value={value}
        maxLength={MAX_LENGTH}
        disabled={disabled}
        placeholder={t.inputPlaceholder}
        className="max-h-44 min-h-12 flex-1 resize-none bg-transparent py-3 text-base leading-6 outline-none placeholder:text-muted-foreground/80 disabled:opacity-60 [unicode-bidi:plaintext]"
        onChange={event => setValue(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {!running && (
        <Button type="button" size="icon" variant="ghost" className="size-12 shrink-0 rounded-full"
          disabled={disabled || photoBusy} onClick={() => photoInput.current?.click()} aria-label={t.photoAttach} title={t.photoAttach}>
          {photoBusy ? <Loader2 className="size-5 animate-spin" /> : <ImagePlus className="size-5" />}
        </Button>
      )}
      {onVoice && (
        <Button
          type="button"
          size="icon"
          variant="success"
          className={cn('size-12 rounded-full', voiceActive && 'animate-pulse bg-success text-background')}
          disabled={disabled}
          onClick={onVoice}
          aria-pressed={voiceActive}
          aria-label={voiceActive ? t.voiceStop : t.voiceStart}
          title={voiceActive ? t.voiceStop : t.voiceStart}
        >
          <Mic className="size-[1.35rem]" />
        </Button>
      )}
      {running ? (
        <Button type="button" size="icon" variant="outline" className="size-12 rounded-full" onClick={onStop} aria-label={t.stop} title={t.stop}>
          <Square className="size-3.5 fill-current" />
        </Button>
      ) : (
        <Button type="submit" size="icon" className="size-12 rounded-full" disabled={(!value.trim() && !photo) || disabled || photoBusy} aria-label={t.send} title={t.send}>
          <ArrowUp className="size-[1.35rem]" strokeWidth={2.5} />
        </Button>
      )}
    </form>
    </div>
  );
}
