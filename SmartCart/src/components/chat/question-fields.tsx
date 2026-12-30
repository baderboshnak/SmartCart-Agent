import { useId, useState } from 'react';
import { Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MixedText } from '@/components/ui/mixed-text';
import { checklistItems, formAnswer, type FormPicks } from '@/lib/shared/question-form';
import type { QuestionForm } from '@/lib/shared/types';
import { cn } from '@/lib/utils';

const FIELD = 'flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 text-[0.95rem] transition has-focus-visible:ring-4 has-focus-visible:ring-ring/30';
const picked = (on: boolean) => on ? 'border-primary/60 bg-primary/12' : 'border-border bg-card/70 hover:border-primary/45';

/** Every open question in one place, answered with one tap on the send button. */
export function QuestionFields({ form, disabled, onSubmit }: { form: QuestionForm; disabled?: boolean; onSubmit: (text: string) => void }) {
  const id = useId();
  // The first option repeats the last choice or adds to the current cart, so it changes the least.
  // A choice the customer has not made before is never picked for them.
  const [picks, setPicks] = useState<FormPicks>(() =>
    Object.fromEntries(form.groups.flatMap(group => group.id === 'choice' ? [] : [[group.id, group.options[0]]])));
  const [selectedItems, setSelectedItems] = useState<ReadonlySet<string>>(new Set());
  const toggle = (item: string) => setSelectedItems(current => {
    const next = new Set(current);
    if (!next.delete(item)) next.add(item);
    return next;
  });
  const { checklist } = form;
  const items = checklistItems(form, picks);
  const canSubmit = !disabled && form.groups.every(group => picks[group.id]) && (!checklist?.numberSelections || selectedItems.size > 0);
  const groups = form.groups.map(group => (
    <fieldset key={group.id} disabled={disabled} className="space-y-2">
      {group.title && <legend dir="auto" className="mb-2 font-semibold">{group.title}</legend>}
      {group.options.map(option => (
        <label key={option} dir="auto" className={cn(FIELD, picked(picks[group.id] === option))}>
          <input type="radio" name={`${id}-${group.id}`} className="size-4 shrink-0 accent-primary" checked={picks[group.id] === option}
            onChange={() => setPicks(current => ({ ...current, [group.id]: option }))} />
          <span>{option}</span>
        </label>
      ))}
    </fieldset>
  ));
  const choiceFirst = form.groups[0] && form.groups[0].id !== 'cart' ? 1 : 0;
  return (
    <form className="mt-3 space-y-4" onSubmit={event => { event.preventDefault(); if (canSubmit) onSubmit(formAnswer(form, picks, selectedItems)); }}>
      {groups.slice(0, choiceFirst)}
      {checklist && items.length > 0 && (
        <fieldset disabled={disabled} className="space-y-2">
          <legend dir="auto" className="mb-1 font-semibold">{checklist.title}</legend>
          <p dir="auto" className="text-sm text-muted-foreground">{checklist.hint}</p>
          {items.map(item => (
            <label key={item} dir="auto" className={cn(FIELD, picked(selectedItems.has(item)))}>
              <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={selectedItems.has(item)} onChange={() => toggle(item)} />
              <span className="min-w-0"><MixedText text={item} /></span>
            </label>
          ))}
        </fieldset>
      )}
      {groups.slice(choiceFirst)}
      <Button type="submit" disabled={!canSubmit}><Check />{form.submit}</Button>
    </form>
  );
}
