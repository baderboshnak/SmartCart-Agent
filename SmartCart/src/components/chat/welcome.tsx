import { ArrowUpRight, BadgeCheck, Cake, CheckCircle2, Keyboard, Languages, MessageSquareText, Mic, Pizza, ScanSearch, ShoppingBasket, Sparkles } from 'lucide-react';
import { useMessages } from '@/lib/i18n/locale';
import { cn } from '@/lib/utils';

const SUGGESTION_STYLES = [
  { icon: ShoppingBasket, tile: 'bg-tint-green/12 text-tint-green' },
  { icon: Pizza, tile: 'bg-tint-amber/14 text-tint-amber' },
  { icon: Cake, tile: 'bg-tint-rose/12 text-tint-rose' },
  { icon: Languages, tile: 'bg-tint-sky/12 text-tint-sky' }
];
const STEP_ICONS = [MessageSquareText, ScanSearch, BadgeCheck];
// The three signal colors of the book's home screen: talk (blue), compare (green), approve (violet).
const STEP_EDGES = ['var(--primary)', 'var(--success)', 'var(--violet)'];
const STEP_TEXT = ['text-primary', 'text-success', 'text-violet'];
// A playful row of groceries at the top of the hero. Purely decorative.
const TILES = [
  { emoji: '🥛', tilt: '-rotate-6', delay: '0s' },
  { emoji: '🥚', tilt: 'rotate-3', delay: '0.6s' },
  { emoji: '🍞', tilt: '-rotate-2', delay: '1.2s' },
  { emoji: '🧀', tilt: 'rotate-6', delay: '1.8s' },
  { emoji: '🍅', tilt: '-rotate-3', delay: '2.4s' }
];

const sectionTitle = 'text-xs font-semibold tracking-[0.16em] text-muted-foreground uppercase';

export function Welcome({ onPick, onVoice, disabled }: { onPick: (text: string) => void; onVoice?: () => void; disabled?: boolean }) {
  const t = useMessages();
  return (
    <div className="flex flex-col gap-10 pb-4">
      <section className="relative isolate overflow-hidden rounded-[2rem] border border-primary/25 bg-card/55 px-5 py-9 text-center shadow-lift sm:px-12 sm:py-14 animate-in fade-in slide-in-from-bottom-2 duration-500">
        <span aria-hidden className="aurora pointer-events-none absolute -top-40 start-1/2 -z-10 size-[30rem] -translate-x-1/2 rounded-full bg-primary/25 blur-3xl rtl:translate-x-1/2" />
        <span aria-hidden className="aurora pointer-events-none absolute -end-28 -bottom-40 -z-10 size-96 rounded-full bg-violet/20 blur-3xl [animation-delay:-7s]" />
        <span aria-hidden className="pointer-events-none absolute inset-x-10 top-0 h-px hairline-glow" />
        <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-4 sm:gap-5">
          <div aria-hidden className="flex items-center gap-2 sm:gap-3.5">
            {TILES.map(tile => (
              <span key={tile.emoji} className={cn('float-soft flex size-11 items-center justify-center rounded-2xl border border-white/10 bg-secondary/80 text-[1.4rem] shadow-lift backdrop-blur sm:size-14 sm:text-[1.75rem]', tile.tilt)} style={{ animationDelay: tile.delay }}>
                {tile.emoji}
              </span>
            ))}
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-3.5 py-1.5 text-sm font-semibold text-accent-foreground">
            <Sparkles className="size-4 text-gold" />{t.welcomeEyebrow}
          </span>
          <h1 className="text-gradient font-display text-[2rem] leading-[1.08] font-bold tracking-tight text-balance sm:text-[3.3rem]">{t.welcomeTitle}</h1>
          <p className="max-w-xl text-[0.95rem] leading-relaxed text-pretty text-muted-foreground sm:text-lg">{t.welcomeBody}</p>
          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-3 pt-1">
            {onVoice && (
              <button
                type="button"
                onClick={onVoice}
                disabled={disabled}
                className="inline-flex items-center gap-2.5 rounded-full border border-success/50 bg-success/12 py-2 ps-2 pe-5 text-base font-semibold text-foreground shadow-glow-success transition hover:-translate-y-0.5 hover:bg-success/18 focus-visible:ring-4 focus-visible:ring-success/30 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60"
              >
                <span className="flex size-9 items-center justify-center rounded-full bg-success text-background"><Mic className="size-[1.1rem]" /></span>
                {t.voiceStart}
              </button>
            )}
            <span className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground"><Keyboard className="size-4" />{t.orType}</span>
          </div>
        </div>
      </section>

      <section aria-labelledby="examples-title" className="space-y-4 animate-in fade-in slide-in-from-bottom-2 delay-100 duration-500 fill-mode-both">
        <h2 id="examples-title" className={sectionTitle}>{t.examplesTitle}</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          {t.suggestions.map((suggestion, index) => {
            const style = SUGGESTION_STYLES[index % SUGGESTION_STYLES.length]!;
            const Icon = style.icon;
            return (
              <button
                key={suggestion.text}
                type="button"
                disabled={disabled}
                onClick={() => onPick(suggestion.text)}
                className="group flex items-start gap-4 rounded-3xl border border-border/70 bg-card/75 p-5 text-start shadow-soft backdrop-blur transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50 hover:shadow-glow-primary focus-visible:ring-4 focus-visible:ring-ring/30 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60"
              >
                <span className={cn('flex size-12 shrink-0 items-center justify-center rounded-2xl', style.tile)}>
                  <Icon className="size-6" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{suggestion.title}</span>
                  <span dir="auto" className="mt-1 block text-[0.95rem] leading-relaxed text-muted-foreground">{suggestion.text}</span>
                </span>
                <ArrowUpRight className="mt-0.5 size-5 shrink-0 text-muted-foreground transition group-hover:text-primary rtl:-scale-x-100" />
              </button>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="how-title" className="space-y-4 animate-in fade-in slide-in-from-bottom-2 delay-200 duration-500 fill-mode-both">
        <h2 id="how-title" className={sectionTitle}>{t.howTitle}</h2>
        <ol className="grid gap-4 sm:grid-cols-3">
          {t.howSteps.map((step, index) => {
            const Icon = STEP_ICONS[index] ?? BadgeCheck;
            return (
              <li key={step.title} className="edge-card rounded-3xl bg-card/75 p-5 shadow-soft backdrop-blur transition-all duration-200" style={{ ['--edge' as string]: STEP_EDGES[index] }}>
                <div className="flex items-center justify-between">
                  <span className={cn('flex size-9 items-center justify-center rounded-full border border-current/40 bg-current/10 font-display text-sm font-bold', STEP_TEXT[index])}>{index + 1}</span>
                  <Icon className={cn('size-5', STEP_TEXT[index])} />
                </div>
                <p className="mt-4 text-[1.05rem] font-semibold">{step.title}</p>
                <p className="mt-1.5 text-[0.95rem] leading-relaxed text-muted-foreground">{step.body}</p>
              </li>
            );
          })}
        </ol>
      </section>

      <ul className="flex flex-wrap justify-center gap-x-6 gap-y-2 text-[0.95rem] text-muted-foreground">
        {t.trust.map(text => (
          <li key={text} className="flex items-center gap-2"><CheckCircle2 className="size-[1.1rem] text-success" />{text}</li>
        ))}
      </ul>
    </div>
  );
}
