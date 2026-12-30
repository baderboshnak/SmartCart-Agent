import type { QuestionForm } from '@/lib/shared/types';

/** Between products in an answer. Product names contain commas, so those cannot separate them. */
export const FORM_SEPARATOR = ' · ';

export type FormPicks = Partial<Record<QuestionForm['groups'][number]['id'], string>>;

/** The products to check for the option picked so far. */
export function checklistItems({ checklist, groups }: QuestionForm, picks: FormPicks): string[] {
  const group = groups.find(entry => entry.id !== 'cart');
  const option = group?.options.indexOf(picks[group.id] ?? '') ?? -1;
  return checklist?.perOption?.[option] ?? checklist?.items ?? [];
}

/** The customer's answers as a readable message, one per line, which the server reads back. */
export function formAnswer(form: QuestionForm, picks: FormPicks, selectedItems: ReadonlySet<string>): string {
  const { checklist } = form;
  if (checklist?.numberSelections) {
    const selected = checklist.items.flatMap((item, index) => selectedItems.has(item) ? [index + 1] : []);
    return selected.length ? `${checklist.have} ${selected.join(', ')}` : checklist.buy;
  }
  const items = checklistItems(form, picks);
  const have = items.filter(item => selectedItems.has(item));
  const buy = items.filter(item => !selectedItems.has(item));
  return [
    ...form.groups.flatMap(group => picks[group.id] ?? []),
    ...(checklist && have.length ? [`${checklist.have}: ${have.join(FORM_SEPARATOR)}`] : []),
    ...(checklist && buy.length ? [`${checklist.buy}: ${buy.join(FORM_SEPARATOR)}`] : [])
  ].join('\n');
}
