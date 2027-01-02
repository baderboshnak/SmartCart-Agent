import type { Db } from 'mongodb';
import type { z } from 'zod';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { tokenize } from '@engine/smartcart-search.mjs';
import { supplierProducts } from '@/lib/catalog/supplier-products';
import { findProducts } from '@/lib/db/products.repository';
import type { Language } from '@/lib/i18n/language';
import { ValidationError } from '@/lib/shared/errors';
import type { PendingClarification, ProductIdentification, ProductPhotoCandidate } from '@/lib/shared/types';
import { validateSearchTerms } from '@/lib/shopping/request-items';
import type { FindRememberedProductArgsSchema } from './schemas';

type Search = z.infer<typeof FindRememberedProductArgsSchema>;
const MAX_PHOTOS = 3;

const copy = {
  en: { candidates: 'Here are possible matches from the catalog.', fewer: 'I found these catalog matches with photos.', none: 'I haven’t found a likely match with a photo yet.' },
  he: { candidates: 'אלו מוצרים מהקטלוג שעשויים להתאים.', fewer: 'אלו המועמדים שמצאתי עם תמונה.', none: 'עדיין לא מצאתי מוצר מתאים עם תמונה.' },
  ar: { candidates: 'هذه منتجات من الكتالوج قد تطابق وصفك.', fewer: 'هذه المنتجات المحتملة التي وجدت لها صورًا.', none: 'لم أجد بعد منتجًا محتملًا له صورة.' },
  ru: { candidates: 'Вот возможные совпадения из каталога.', fewer: 'Вот возможные совпадения, для которых нашлись фотографии.', none: 'Подходящего товара с фотографией пока не нашлось.' }
};

async function photos(db: Db, offers: CatalogRecord[], signal: AbortSignal): Promise<ProductPhotoCandidate[]> {
  const productCode = (offer: CatalogRecord) => offer.productCode.replace(/^0+(?=\d)/u, '');
  const candidates: ProductPhotoCandidate[] = [];
  const seen = new Set<string>();
  for (let start = 0; start < offers.length && candidates.length < MAX_PHOTOS; start += 8) {
    signal.throwIfAborted();
    const batch = offers.slice(start, start + 8).filter(offer => !seen.has(productCode(offer)));
    const metadata = await supplierProducts(db, batch.map(offer => offer._id));
    for (const offer of batch) {
      const product = metadata[offer._id];
      if (!product?.imageUrl || seen.has(productCode(offer))) continue;
      if (!product.imageFromSupplier && (!product.online || offer.retailer === 'rami_levy')) continue;
      seen.add(productCode(offer));
      candidates.push({ productId: offer._id, name: product.name || offer.name });
      if (candidates.length === MAX_PHOTOS) break;
    }
  }
  return candidates;
}

export async function identifyProduct(db: Db, search: Search, previous: ProductIdentification | undefined,
  language: Language, signal: AbortSignal, storeKeys?: readonly string[]): Promise<PendingClarification> {
  if (search.reference && !previous?.candidates[search.reference - 1]) {
    throw new ValidationError('Use only a photo number from the previous product search.');
  }
  if (/[?؟？]/u.test(search.question.replace(/[?؟？]\s*$/u, '')) || /[\r\n]/u.test(search.question)) {
    throw new ValidationError('Ask one brief question to distinguish the possible products.');
  }
  const terms = validateSearchTerms([...new Set([...search.searchTerms, ...(previous?.terms ?? [])])].slice(0, 6));
  const refinements = search.refinementTerms?.length ? validateSearchTerms(search.refinementTerms) : [];
  const criteria = [
    ...terms.map((term, index) => ({ term, score: 12 - index, refinement: false })),
    ...refinements.map((term, index) => ({ term, score: 100 - index, refinement: true }))
  ];
  const reference = search.reference ? previous?.candidates[search.reference - 1] : undefined;
  const referenceWords = new Set(tokenize(reference?.name ?? ''));
  const results = await Promise.all(criteria.map(({ term }) => findProducts(db, { terms: [term], storeKeys, limit: 260 })));
  const matches = new Map<string, { product: CatalogRecord; score: number; base: boolean }>();
  results.forEach(({ products }, index) => {
    const criterion = criteria[index]!;
    for (const product of products) {
      const hit = matches.get(product._id) ?? { product, score: tokenize(product.name).filter(word => referenceWords.has(word)).length, base: false };
      hit.score += criterion.score;
      hit.base ||= !criterion.refinement;
      matches.set(product._id, hit);
    }
  });
  const rank = [...matches.values()].filter(hit => hit.base).sort((a, b) => b.score - a.score || a.product._id.localeCompare(b.product._id));
  const multipleStores = new Set<string>();
  const offers = rank.flatMap(({ product }) => {
    const sameRetailer = `${product.retailer}:${product.productCode}`;
    if (multipleStores.has(sameRetailer)) return [];
    multipleStores.add(sameRetailer);
    return [product];
  }).slice(0, 24);
  const candidates = await photos(db, offers, signal);
  const t = copy[language];
  const intro = candidates.length === MAX_PHOTOS ? t.candidates : candidates.length ? t.fewer : t.none;
  const question = /[?؟？]$/u.test(search.question) ? search.question : `${search.question}${language === 'ar' ? '؟' : '?'}`;
  return {
    question: `${intro}\n\n${question}`, options: [],
    productIdentification: {
      terms, candidates, clues: [...(previous?.clues ?? []), search.requestText].slice(-5)
    }
  };
}
