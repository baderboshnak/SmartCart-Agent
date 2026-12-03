import type { Language } from '@/lib/i18n/language';

const copy = {
  en: { dish: 'Possible dish', visible: 'Visible in the photo', assumptions: 'My assumptions for the home version', clearer: 'Send a clearer photo or describe the dish so I can suggest a recipe.' },
  he: { dish: 'ייתכן שזו המנה', visible: 'מה רואים בתמונה', assumptions: 'ההשערות שלי לגרסה הביתית', clearer: 'אפשר לשלוח תמונה ברורה יותר או לתאר את המנה כדי שאוכל להציע מתכון.' },
  ar: { dish: 'الطبق المحتمل', visible: 'ما يظهر في الصورة', assumptions: 'افتراضاتي للنسخة المنزلية', clearer: 'أرسل صورة أوضح أو صف الطبق حتى أقترح وصفة.' },
  ru: { dish: 'Возможное блюдо', visible: 'Что видно на фото', assumptions: 'Мои предположения для домашней версии', clearer: 'Пришлите более чёткое фото или опишите блюдо, чтобы я мог предложить рецепт.' }
};

export function photoDescription(language: Language, dish: string, visible: string[], assumptions: string[]): string {
  const t = copy[language];
  return [
    `**${t.dish}** \n${dish}`,
    visible.length ? `**${t.visible}** \n${visible.join(' · ')}` : '',
    `**${t.assumptions}** \n${assumptions.map(assumption => '- ' + assumption).join('\n')}`
  ].filter(Boolean).join('\n\n');
}

export const clearerPhotoMessage = (language: Language) => copy[language].clearer;
