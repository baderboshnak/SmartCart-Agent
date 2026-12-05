import type { Metadata, Viewport } from 'next';
import { Noto_Sans_Arabic, Plus_Jakarta_Sans, Rubik, Sora } from 'next/font/google';
import { messages } from '@/lib/i18n/messages';
import { THEME_STORAGE_KEY } from '@/lib/client/theme';
import './globals.css';

const jakarta = Plus_Jakarta_Sans({ subsets: ['latin'], variable: '--font-jakarta', display: 'swap' });
// Sora sets the headlines; Rubik carries Hebrew and Russian in the same geometric voice.
const sora = Sora({ subsets: ['latin'], variable: '--font-sora', display: 'swap' });
// Catalog product names are Hebrew; customers also chat in Arabic and Russian. Browsers only
// download these files when the page shows those scripts.
const rubik = Rubik({ subsets: ['hebrew', 'cyrillic'], variable: '--font-rubik', display: 'swap' });
const arabic = Noto_Sans_Arabic({ subsets: ['arabic'], variable: '--font-arabic', display: 'swap' });

export const metadata: Metadata = {
  title: 'SmartCart · Your grocery assistant',
  description: 'Tell SmartCart what you need. It compares real Shufersal and Rami Levy prices and builds the best complete basket.'
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#0b1020' },
    { media: '(prefers-color-scheme: dark)', color: '#0b1020' }
  ]
};

// Applies a theme the visitor chose before the first paint, so the page never flashes.
const themeScript = `try{var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const locale = messages.en;
  return (
    <html
      lang={locale.lang}
      dir={locale.dir}
      className={`${jakarta.variable} ${sora.variable} ${rubik.variable} ${arabic.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
