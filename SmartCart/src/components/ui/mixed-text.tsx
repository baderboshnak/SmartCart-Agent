import { detectLanguage } from '@/lib/i18n/language';

const SCRIPT_RUN = /[\p{Script=Hebrew}\p{M}]+|[\p{Script=Arabic}\p{M}]+|[\p{Script=Cyrillic}\p{M}]+|[\p{Script=Latin}\p{M}]+|[^\p{L}\p{M}]+|./gu;

/** Keep the original character order and give screen readers the language of each script. */
export function MixedText({ text }: { text: string }) {
  return [...text.matchAll(SCRIPT_RUN)].map(([value], index) => {
    const language = detectLanguage(value);
    return language ? <span key={index} lang={language}>{value}</span> : value;
  });
}
