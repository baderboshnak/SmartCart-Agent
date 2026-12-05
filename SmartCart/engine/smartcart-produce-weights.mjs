/**
 * Typical weight of ONE piece of loose produce, for produce the stores sell by the kilogram.
 * "2 onions" is priced as 2 × 150 g of the per-kg product. The result is always an estimate:
 * the store weighs the real pieces, so baskets mark these lines as estimated weights.
 *
 * The more specific names come first ("sweet potato" before "potato", "cherry tomatoes" before
 * "tomatoes"). Only an item whose product or search term names the produce gets a weight.
 */
const TYPICAL_PIECES = [
  [/(?:בצל\s*ירוק|green\s+onions?|spring\s+onions?|scallions?)/iu, null],
  [/(?:עגבניות?\s*שרי|cherry\s+tomato(?:es)?)/iu, 15],
  [/(?:בטט(?:ה|ות)|sweet\s+potato(?:es)?)/iu, 300],
  [/(?:תפוח(?:י)?\s*אדמה|תפו["״׳']?א|potato(?:es)?)/iu, 200],
  [/(?:פלפל\s*(?:חריף|צ['׳]ילי)|chil(?:i|e|li)\s*peppers?)/iu, 20],
  [/(?:פלפל(?:ים)?(?!\s*שחור)|bell\s+peppers?|(?<!black\s)peppers?)/iu, 180],
  [/(?:בצל(?:ים)?|onions?)/iu, 150],
  [/(?:שום|garlic)/iu, 50],
  [/(?:עגבני(?:ה|ות|יה|יות)|tomato(?:es)?)/iu, 120],
  [/(?:מלפפונ(?:ים)?|מלפפון|cucumbers?)/iu, 120],
  [/(?:גזר(?:ים)?|carrots?)/iu, 100],
  [/(?:קישוא(?:ים)?|zucchinis?|courgettes?)/iu, 200],
  [/(?:חציל(?:ים)?|eggplants?|aubergines?)/iu, 350],
  [/(?:אבוקדו|avocados?)/iu, 220],
  [/(?:ליים|לימ(?:ה|ות)\s*ירוק|limes?)/iu, 70],
  [/(?:לימונ(?:ים)?|לימון|lemons?)/iu, 110],
  [/(?:קלמנטינ(?:ה|ות)|מנדרינ(?:ה|ות)|clementines?|mandarins?|tangerines?)/iu, 90],
  [/(?:תפוז(?:ים)?|oranges?)/iu, 200],
  [/(?:אשכולי(?:ת|ות)|grapefruits?)/iu, 350],
  [/(?:תפוח(?:י|ים)?(?:\s*עץ)?|apples?)/iu, 180],
  [/(?:אגס(?:ים)?|pears?)/iu, 180],
  [/(?:בננ(?:ה|ות)|bananas?)/iu, 130],
  [/(?:מנגו|mangos?|mangoes)/iu, 350],
  [/(?:אפרסק(?:ים)?|peach(?:es)?)/iu, 150],
  [/(?:נקטרינ(?:ה|ות)|nectarines?)/iu, 150],
  [/(?:שזיפ(?:ים)?|שזיף|plums?)/iu, 60],
  [/(?:קולורבי|kohlrabi)/iu, 250],
  [/(?:סלק|beets?|beetroots?)/iu, 200],
  [/(?:קישוא|squash)/iu, 200],
  [/(?:כרובית|cauliflowers?)/iu, 800],
  [/(?:ברוקולי|broccoli)/iu, 400],
  [/(?:כרוב|cabbages?)/iu, 1200],
  [/(?:תירס|corn)/iu, 300],
  [/(?:אננס|pineapples?)/iu, 1500],
  [/(?:מלונ(?:ים)?|מלון|melons?)/iu, 1500]
];

// Each name must start a word: "שום" (garlic) is not the start of "שומשום" (sesame).
const PIECES = TYPICAL_PIECES.map(([pattern, grams]) => [new RegExp(`(?<!\\p{L})${pattern.source}`, 'iu'), grams]);

function producePiece(item) {
  const names = [item?.product, ...(Array.isArray(item?.searchTerms) ? item.searchTerms : [])]
    .filter(name => typeof name === 'string' && name.trim());
  for (const name of names) {
    const found = PIECES.find(([pattern]) => pattern.test(name));
    if (found) return found;
  }
  return null;
}

/**
 * Loose fruit and vegetables. Only these are bought by estimated weight; other weighed goods
 * (deli cheese, meat counters) keep needing the customer to confirm the weight.
 */
export function isLooseProduce(item) {
  return producePiece(item) !== null;
}

/** Grams for one piece of the requested produce, or null when SmartCart has no reliable weight. */
export function typicalUnitGrams(item) {
  return producePiece(item)?.[1] ?? null;
}
