import { Fragment, type ReactNode } from 'react';
import { ChevronRight, CloudAlert, ImageIcon, Mic, RotateCw } from 'lucide-react';
import { LogoMark } from '@/components/brand/logo-mark';
import { ChatAttachment } from '@/components/chat/chat-attachment';
import { StepList } from '@/components/chat/agent-activity';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import type { ClientMessage } from '@/lib/client/api';
import { count } from '@/lib/client/format';
import { useMessages } from '@/lib/i18n/locale';


function inline(text: string): ReactNode[] {
  // **bold** only; everything else stays plain text (no HTML is ever injected).
  return text.split(/(\*\*[^*]+\*\*)/gu).map((part, index) =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4
      ? <strong key={index} className="font-semibold"><MixedText text={part.slice(2, -2)} /></strong>
      : <Fragment key={index}><MixedText text={part} /></Fragment>);
}

/** Minimal, safe rendering of the assistant's markdown-like answers. */
function RichText({ content }: { content: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (!list.length) return;
    blocks.push(
      <ul key={`list-${blocks.length}`} className="my-1 list-disc space-y-1 ps-5 marker:text-primary">
        {list.map((item, index) => <li key={index} dir="auto">{inline(item)}</li>)}
      </ul>
    );
    list = [];
  };
  for (const line of content.split('\n')) {
    const bullet = /^\s*(?:[-*•]|\d+\.)\s+(.*)$/u.exec(line);
    if (bullet) {
      list.push(bullet[1]!);
      continue;
    }
    flush();
    const heading = /^\s*#{1,4}\s+(.*)$/u.exec(line);
    if (heading) blocks.push(<p key={blocks.length} dir="auto" className="mt-1 font-semibold">{inline(heading[1]!)}</p>);
    else if (line.trim()) blocks.push(<p key={blocks.length} dir="auto">{inline(line)}</p>);
    else blocks.push(<div key={blocks.length} className="h-1.5" />);
  }
  flush();
  return <div className="space-y-1.5">{blocks}</div>;
}

export function MessageBubble({ message, onOption, onRetry, disabled }: {
  message: ClientMessage;
  onOption: (text: string) => void;
  /** Offered on the latest failed answer: sends the customer's last message again. */
  onRetry?: () => void;
  disabled?: boolean;
}) {
  const t = useMessages();
  if (message.role === 'user') {
    return (
      <div className="flex justify-end animate-in fade-in slide-in-from-bottom-1 duration-300">
        <div className="flex max-w-[85%] flex-col items-end gap-1">
          <div dir="auto" className="rounded-3xl rounded-se-md border border-primary/55 bg-linear-to-br from-primary/22 to-primary-strong/14 px-5 py-3 text-base leading-relaxed whitespace-pre-wrap text-foreground shadow-glow-primary [unicode-bidi:plaintext]">
            <MixedText text={message.content} />
          </div>
          {message.via === 'voice' && (
            <span className="flex items-center gap-1 px-1 text-xs text-muted-foreground"><Mic className="size-3" aria-hidden />{t.spoken}</span>
          )}
          {message.hasPhoto && <span className="flex items-center gap-1 px-1 text-xs text-muted-foreground"><ImageIcon className="size-3" aria-hidden />{t.photoAttached}</span>}
        </div>
      </div>
    );
  }

  const isError = message.kind === 'error';
  return (
    <div className="flex gap-3 animate-in fade-in slide-in-from-bottom-1 duration-300">
      {isError
        ? <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-warning-soft text-gold-foreground"><CloudAlert className="size-5" /></span>
        : <span className="h-fit shrink-0 self-start rounded-full p-0.5 ring-1 ring-success/55 shadow-glow-success"><LogoMark className="size-9 rounded-full" /></span>}
      <div className="min-w-0 max-w-[88%] flex-1 space-y-2">
        {isError ? (
          <div className="rounded-3xl rounded-ss-md border border-warning/40 bg-warning-soft px-5 py-4">
            <p className="font-semibold">{t.errorTitle}</p>
            <p dir="auto" className="mt-1 text-[0.95rem] leading-relaxed text-foreground/80"><MixedText text={message.content} /></p>
            {onRetry && (
              <Button size="sm" variant="outline" className="mt-3" disabled={disabled} onClick={onRetry}>
                <RotateCw />{t.tryAgain}
              </Button>
            )}
          </div>
        ) : (
          <div dir="auto" className="rounded-3xl rounded-ss-md border border-success/35 bg-card/85 px-5 py-4 text-base leading-relaxed shadow-soft backdrop-blur">
            <RichText content={message.content} />
          </div>
        )}
        {message.attachment && <ChatAttachment attachment={message.attachment} />}
        {message.kind === 'clarification' && !!message.options?.length && (
          <div className="flex flex-wrap gap-2">
            {message.options.map(option => (
              <button
                key={option}
                type="button"
                disabled={disabled}
                onClick={() => onOption(option)}
                dir="auto"
                className="rounded-full border border-primary/45 bg-primary/8 px-3.5 py-1.5 text-sm font-semibold text-accent-foreground shadow-soft transition hover:-translate-y-px hover:bg-primary/16 hover:shadow-glow-primary focus-visible:ring-4 focus-visible:ring-ring/30 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
              >
                <MixedText text={option} />
              </button>
            ))}
          </div>
        )}
        {!!message.steps?.length && (
          <details className="group">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-full px-2.5 py-1 text-sm font-medium text-muted-foreground transition select-none hover:bg-accent/60 hover:text-foreground [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 transition-transform group-open:rotate-90 rtl:-scale-x-100" />
              {t.howIDidIt} · {count(message.steps.length, t.step, t.steps)}
            </summary>
            <div className="mt-2 rounded-2xl border border-border/70 bg-card/60 p-4 backdrop-blur"><StepList steps={message.steps} /></div>
          </details>
        )}
      </div>
    </div>
  );
}
