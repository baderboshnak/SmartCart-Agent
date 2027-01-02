import { Loader2, Mic, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import type { VoiceState } from '@/lib/client/voice-session';
import { useMessages } from '@/lib/i18n/locale';


/** Rings while listening, sound bars while speaking, a spinner while connecting or working. */
function VoiceOrb({ state }: { state: VoiceState }) {
  return (
    <span
      data-state={state}
      aria-hidden
      className="voice-orb flex size-12 items-center justify-center rounded-full bg-success text-background shadow-glow-success sm:row-span-2 sm:self-start"
    >
      {state === 'speaking' ? (
        <span className="flex h-5 items-center gap-[3px]">
          {[0, 1, 2, 3, 4].map(index => (
            <span key={index} className="wave-bar h-full w-[3px] rounded-full bg-current" style={{ animationDelay: `${index * 0.12}s` }} />
          ))}
        </span>
      ) : state === 'listening' ? <Mic className="size-5" /> : <Loader2 className="size-5 animate-spin" />}
    </span>
  );
}

/** Voice status and live captions while a voice session is open. */
export function VoiceBar({ state, caption, onStop }: { state: VoiceState; caption: { user: string; assistant: string }; onStop: () => void }) {
  const t = useMessages();
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1.5 rounded-3xl border border-primary/20 bg-card p-3.5 shadow-lift animate-in fade-in slide-in-from-bottom-2 duration-300 sm:gap-y-0" aria-live="polite">
      <VoiceOrb state={state} />
      <p className="text-sm font-semibold sm:pt-0.5">{t.voiceStates[state]}</p>
      <Button size="sm" variant="outline" className="sm:row-span-2 sm:self-start" onClick={onStop}><X />{t.voiceStop}</Button>
      <div className="col-span-3 min-w-0 sm:col-span-1 sm:col-start-2">
        <p className="text-xs text-muted-foreground">{t.voiceHints[state]}</p>
        {(caption.user || caption.assistant) && (
          <div className="mt-2.5 space-y-1.5 rounded-2xl bg-surface p-3 text-sm leading-relaxed">
            {caption.user && <p><span className="font-semibold text-muted-foreground">{t.voiceYou}: </span><bdi><MixedText text={caption.user} /></bdi></p>}
            {caption.assistant && <p><span className="font-semibold text-primary">{t.appName}: </span><bdi><MixedText text={caption.assistant} /></bdi></p>}
          </div>
        )}
      </div>
    </div>
  );
}
