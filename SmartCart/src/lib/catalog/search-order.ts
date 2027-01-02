import type { CatalogRecord } from '@engine/engine-types.mjs';
import { normalizeAmount } from '@engine/smartcart-package.mjs';
import { catalogNameWords, phraseWords, wordMatcher } from '@engine/smartcart-search.mjs';

/** After these words a name no longer says what the product is: "שמפו בניחוח תפוח", "חטיף ללא חלב". */
const ONLY_NAMED = /^(?:ב?(?:טעם|ריח|ניחוח)|ללא|בלי|נטול)$/u;
/** A name that has not said the searched word by now is about something else. */
const FIRST_WORDS = 3;
/** "תפוח אדמה" is a potato and "אגוזי אדמה" are peanuts, not kinds of apples and nuts. */
const OF_THE_GROUND = 'אדמה';

/** The price per kilo, litre or ten pieces, so a large pack is compared with a small one. */
function unitPrice({ pricing, package: pack }: CatalogRecord): number {
  const size = normalizeAmount(pack?.quantity, pack?.unit);
  const price = pricing.listedPriceIls;
  if (!size) return price;
  if (size.family === 'count') return size.amountBase > 1 ? price * 10 / size.amountBase : price;
  return price * 1000 / size.amountBase;
}

/**
 * The products a search found, the most likely ones first. Hebrew names start with what the product is, so a
 * name that says the searched word late, or only as a taste or as missing, comes last. Then counts how many
 * words of the search and of `details` (the other words of the request) the name has, and then the price per
 * kilo, litre or piece.
 */
export function rankCatalogResults(records: CatalogRecord[], terms: readonly string[], details: readonly string[] = []): CatalogRecord[] {
  const phrases = terms.map(phraseWords).filter(words => words.length > 0);
  const kinds = [...new Set(phrases.map(words => words[0]!))].map(wordMatcher);
  const asked = [...new Set([...phrases.flat(), ...details.flatMap(phraseWords)])];
  const words = asked.map(wordMatcher);
  const asksForTaste = asked.some(word => ONLY_NAMED.test(word));
  const asksForGround = asked.includes(OF_THE_GROUND);
  return records.map(record => {
    const name = catalogNameWords(record.name);
    const at = name.findIndex(word => kinds.some(matches => matches(word)));
    const unlikely = at < 0 || at >= FIRST_WORDS || (at > 0 && !asksForTaste && ONLY_NAMED.test(name[at - 1]!)) ||
      (!asksForGround && name[at + 1] === OF_THE_GROUND);
    const shared = words.filter(matches => name.some(matches)).length;
    return { record, order: [Number(unlikely), -shared, at, unitPrice(record)] };
  }).sort((a, b) => a.order[0]! - b.order[0]! || a.order[1]! - b.order[1]! || a.order[2]! - b.order[2]! || a.order[3]! - b.order[3]! ||
    (a.record._id < b.record._id ? -1 : 1)).map(({ record }) => record);
}
