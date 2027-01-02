// Catalog names may describe the contents of a sale package more precisely
// than its structured metadata. Only explicit quantity wording is evidence.
const unitGroups = [
  { family: 'mass', factor: 1, base: 'g', aliases: ['g', 'gr', 'gram', 'grams', 'ג', 'ג׳', 'גרם', 'גרמים', 'גר', 'גר׳'] },
  { family: 'mass', factor: 1000, base: 'g', aliases: ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'קג', 'ק"ג', 'קילו', 'קילוגרם', 'קילוגרמים'] },
  { family: 'volume', factor: 1, base: 'ml', aliases: ['ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres', 'מל', 'מ"ל', 'מיליליטר'] },
  { family: 'volume', factor: 1000, base: 'ml', aliases: ['l', 'lt', 'liter', 'liters', 'litre', 'litres', 'ל', 'ל׳', 'לי', 'ליטר', 'ליטרים'] },
  // Toilet paper, paper towels, foil and cling film are listed by their total length.
  { family: 'length', factor: 1, base: 'm', aliases: ['m'] },
  { family: 'count', factor: 1, base: 'units', aliases: ['units', 'unit', 'piece', 'pieces', 'pcs', 'pc', 'each', 'יחידות', 'יחידה', 'יח', 'יחי', 'יח׳'] }
];

const containerGroups = [
  ['bottle', 'bottles', 'בקבוק', 'בקבוקים', 'בקבוקי', 'בק'],
  ['can', 'cans', 'פחית', 'פחיות'],
  ['carton', 'cartons', 'קרטון', 'קרטונים'],
  ['loaf', 'loaves', 'כיכר', 'כיכרות'],
  ['bag', 'bags', 'שקית', 'שקיות'],
  ['roll', 'rolls', 'גליל', 'גלילים'],
  ['capsule', 'capsules', 'כמוסה', 'כמוסות', 'קפסולה', 'קפסולות'],
  // A sale package of any kind: "2 packs of pasta", "a box of tea", "שתי חבילות".
  ['pack', 'packs', 'חבילה', 'חבילת', 'חבילות', 'package', 'packages', 'packet', 'packets', 'box', 'boxes',
    'אריזה', 'אריזת', 'אריזות', 'קופסה', 'קופסא', 'קופסת', 'קופסאות', 'باكيت', 'باكيتات']
];
export const CONTAINER_UNITS = Object.freeze(containerGroups.map(([canonical]) => canonical));
const countUnit = unitGroups.at(-1);
const containerLabels = containerGroups.flat();
const pluralContainerLabels = containerGroups.flatMap(([, plural, , hebrew]) => [plural, hebrew]);
const countLabels = [...countUnit.aliases.filter(unit => unit !== 'each'), ...containerLabels];
// Lengths are read from the package data only: "3M" in a name is a brand.
const measureLabels = unitGroups.filter(unit => !['count', 'length'].includes(unit.family)).flatMap(unit => unit.aliases);

function normalizedText(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[״“”]/gu, '"').replace(/['’‘]/gu, '׳')
    .replace(/\p{Cf}/gu, '');
}

export function parseUnit(value) {
  const label = unitLabel(value);
  return unitGroups.find(unit => unit.aliases.includes(label)) ??
    (containerLabels.includes(label) ? countUnit : null);
}

const unitLabel = value => normalizedText(value).replace(/[.\s]/gu, '');
export const containerType = value => containerGroups.find(group => group.includes(unitLabel(value)))?.[0];

export function normalizeAmount(amount, unit) {
  const definition = parseUnit(unit);
  if (!definition || !Number.isFinite(amount) || amount <= 0 ||
      (definition.family === 'count' && !Number.isSafeInteger(amount))) return null;
  const amountBase = amount * definition.factor;
  const ticks = Math.round(amountBase * 1000);
  if (ticks <= 0 || !Number.isSafeInteger(ticks) || Math.abs(ticks - amountBase * 1000) > 1e-5) return null;
  return { family: definition.family, base: definition.base, amountBase: ticks / 1000 };
}

/**
 * True when a requested count means a number of sale packages: "2 packs" of anything, or
 * "3 units" of a product sold in fixed liter or gram packages ("3 milk" is three cartons).
 * Weighed products and counted packages (a 12-egg carton) keep their usual meaning.
 */
export function countsPackages(requestedUnit, packageAmount, isWeighted) {
  if (isWeighted || !packageAmount) return false;
  if (containerType(requestedUnit) === 'pack') return true;
  // "3 לחם" is three 750 g loaves and "2 חלב" two liter cartons. Fresh produce is mostly weighed,
  // so it keeps its usual meaning; a fixed bag of produce is counted in bags, as the cart shows.
  // "32 units" of toilet paper may mean rolls, so a length never turns units into packages.
  return parseUnit(requestedUnit) === countUnit && !containerType(requestedUnit) && !['count', 'length'].includes(packageAmount.family);
}

/**
 * The same question for one product, read with no requested amount. A multipack of whole pieces
 * ("מים 6*1.5 ליטר") holds six of "6 waters", so its pieces count instead of the sale package.
 */
export function buysSalePackages(requestedUnit, plain, isWeighted) {
  const pieces = plain.packageInterpretation.evidence.find(entry => entry.kind === 'MULTIPACK_COUNT')?.quantity ?? 1;
  return countsPackages(requestedUnit, plain.packageAmount, isWeighted) && (pieces === 1 || containerType(requestedUnit) === 'pack');
}

export function normalizeRequestedQuantity(quantity) {
  const minimum = normalizeAmount(quantity?.amount, quantity?.unit);
  if (!minimum) return null;
  if (quantity.maxAmount === undefined) return { ...minimum, maxAmountBase: null };

  const maximum = normalizeAmount(quantity.maxAmount, quantity.unit);
  if (!maximum || maximum.amountBase < minimum.amountBase) return null;
  return { ...minimum, maxAmountBase: maximum.amountBase };
}

function alternatives(labels) {
  return [...labels].sort((a, b) => b.length - a.length)
    .map(label => label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
}

const countPattern = alternatives(countLabels);
const unitPattern = alternatives([...countLabels, ...measureLabels]);
const number = String.raw`(?<![\d.,/+\-])\d+(?:[.,]\d+)?`;
const wordEnd = String.raw`(?![\p{L}\p{N}%])`;
const multiplier = String.raw`[x×*]`;
const trailingContainerPattern = alternatives(pluralContainerLabels);
const forward = new RegExp(
  String.raw`(?<count>${number})\s*(?:(?<label>${countPattern})${wordEnd}\s*(?:${multiplier}|of\b|של(?!\p{L}))|${multiplier})\s*(?<size>${number})\s*(?<unit>${unitPattern})${wordEnd}(?:\s+(?<trailingLabel>${trailingContainerPattern})${wordEnd})?`, 'gu'
);
const reverse = new RegExp(
  String.raw`(?<size>${number})\s*(?<unit>${unitPattern})\s*${multiplier}\s*(?<count>${number})(?:\s*(?<label>${countPattern}))?${wordEnd}(?![.,]\d)`, 'gu'
);
const labeledAmount = new RegExp(String.raw`(?<size>${number})\s*(?<unit>${unitPattern})${wordEnd}`, 'gu');
const packCount = new RegExp(
  String.raw`(?:(?<![\p{L}\p{N}])(?:pack\s+of|מארז(?:\s+של)?)\s+(?<prefix>${number})${wordEnd}(?!\s*[-–—/+])|(?<suffix>${number})\s*[- ]\s*pack${wordEnd})`, 'gu'
);
const ambiguousQuantity = new RegExp(
  String.raw`(?:${number}\s*(?:[-–—/+]|\bto\b|עד)\s*|(?:[~≈]|(?:כ|בערך)\s*[-־]?\s+|כ[-־]))\d+(?:[.,]\d+)?\s*(?:${unitPattern})${wordEnd}`, 'u'
);
const unfinishedMultiplier = new RegExp(String.raw`${number}\s*${multiplier}\s*(?=\d)`, 'gu');
const singleContainer = new RegExp(
  // "בק." is the catalogs' short form of בקבוק, often glued to the size ("מיץ תפוזים בק.400מל").
  // "בקרטון" is "in a carton", but "בגליל" is a place.
  String.raw`(?<![\p{L}\p{N}])(?:ב(?!גליל))?(?<label>(?:${alternatives(containerGroups.flatMap(([singular, , hebrew]) => [singular, hebrew]))})(?![\p{L}\p{N}])|בק\.(?!\p{L}))`, 'gu'
);
const pluralContainer = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:${trailingContainerPattern})(?![\p{L}\p{N}])`, 'u'
);
const continuedQuantity = /^\s*(?:[x×*+]|or\b|או(?!\p{L}))\s*\d+(?:[.,]\d+)?(?![\d.,]|\s*[%٪])/u;
const anyContainer = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:ב(?!גליל))?(?<label>${alternatives(containerLabels)})(?!\p{L})`, 'gu'
);
/** Hebrew names for a pack of a known size: "שישייה" is a six-pack. */
const packWords = [
  [2, 'זוג|צמד'], [3, 'שלישי(?:יה|ה|ית|ות)'], [4, 'רביעי(?:יה|ה|ית|ות)'], [5, 'חמישי(?:יה|ה|ית|ות)'],
  [6, 'שישי(?:יה|ה|ית|ות)'], [8, 'שמיני(?:יה|ה|ית)'], [10, 'עשירי(?:יה|ה|ית|ות)'], [12, 'תריסר']
].map(([size, words]) => [size, new RegExp(String.raw`(?<!\p{L})ב?(?:${words})(?!\p{L})`, 'u')]);
const unknownPack = /(?<!\p{L})(?:multipack|bundle|pack|מארז|מאגדת|מולטיפק|זוגות)(?!\p{L})/u;
const teaBags = /(?<!\p{L})(?:תה|חליט\p{L}*|tea)(?!\p{L})/u;
const milk = /(?<!\p{L})(?:חלב|milk)(?!\p{L})/u;
// Up to half a liter, these are sold in a can, a bottle or a carton.
const smallDrink = /בירה|קולה|ספרייט|פאנטה|שוופס|פפסי|אנרגיה|(?<!\p{L})(?:מיץ(?!\s+לימון)|נקטר|משקה|שוקו|תה|קפה)(?!\p{L})|beer|cola|coke|sprite|fanta|pepsi|energy|(?<!\p{L})(?:juice|nectar|drink|iced tea|iced coffee)(?!\p{L})/u;
const frozen = /קפוא|מוקפא|סנפרוסט|frozen/u;
const paperRoll = /טואלט|מגבת|מגבות|toilet|towel/u;
// "יוגורט פרו 20 גרם חלבון" holds 20 grams of protein. Its own weight is another number.
const nutrientAmount = new RegExp(String.raw`${number}\s*(?:mg|מ"ג|מג|${alternatives(unitGroups[0].aliases)})\s*(?:של\s+)?(?:חלבון|סיבים|סוכר(?!יות|ים)|סוכרים|שומן|פחמימות|קפאין|נתרן|protein|fib(?:er|re)|sugar|fat|carbs|caffeine)(?!\p{L})`, 'gu');
const weightedWording = /במשקל|לפי משקל|\b(?:sold|priced) by weight\b|\bper\s+(?:kg|kilograms?)\s*$|(?:^|[\s/])ל\s*-?\s*ק"?ג\s*$/u;

function numeric(value) {
  // A comma before exactly three digits could be a decimal or thousands
  // separator. Treating "1,000 g" as 1 g can distort the basket.
  return /^[1-9]\d{0,2},\d{3}$/.test(value) ? NaN : Number(value.replace(',', '.'));
}

/** The one container type a product name mentions anywhere ("פחיות330*6מל"), if any. */
function namedContainer(title) {
  const types = new Set([...title.matchAll(anyContainer)].map(match => containerType(match.groups.label)).filter(type => type !== 'pack'));
  return types.size === 1 ? types.values().next().value : undefined;
}

/** Whether the catalog itself says that this product comes in this container. */
export function documentsContainer(product, container) {
  return container !== undefined && [containerType(product?.package?.unit), namedContainer(normalizedText(product?.name))].includes(container);
}

/**
 * "מי עדן6*1.5" listed as 9 liters or "מים500*12" as 6: the size has no unit in the name, but the
 * two numbers multiply to the listed total, so the smaller whole number is the count.
 */
function gluedMultipack(text, structured) {
  const match = /^(\d+(?:[.,]\d+)?)\s*(?:יחידות|יח׳?)?\s*[x×*]\s*(\d+(?:[.,]\d+)?)(?![\d.,]|\s*[x×*%+]\s*\d?)/u.exec(text);
  if (!match || !['mass', 'volume'].includes(structured?.family)) return null;
  const sizes = [numeric(match[1]), numeric(match[2])];
  const product = sizes[0] * sizes[1];
  const listed = [1, 1000].find(factor => Math.abs(product * factor - structured.amountBase) < 0.01);
  // In liters or kilos the count is written first: "6*2" is six bottles of two liters.
  const count = listed === 1000 && Number.isInteger(sizes[0]) ? sizes[0] : Math.min(...sizes.filter(Number.isInteger));
  return listed && Number.isInteger(count) && count > 1 ? { count, text: match[0] } : null;
}

const packWordSize = title => packWords.find(([, pattern]) => pattern.test(title))?.[0] ?? null;

/**
 * Stores rarely write the container in the product name: "לחם אחיד 750 גרם" is one loaf and
 * "יין מרלו 750 מ״ל" one bottle. Returns how many requested containers one sale package holds,
 * or null when the name leaves a real doubt: a can or a bottle of beer, a carton or a bottle of
 * juice for one, a bag or a carton of milk, or a pack of unknown size.
 */
function impliedContainerCount(container, title, item, structured, facts) {
  if ([...title.matchAll(anyContainer)].length) return null;
  const wording = normalizedText([title, item?.product, ...(Array.isArray(item?.searchTerms) ? item.searchTerms : [])].join(' '));
  const named = facts.get('count')?.amountBase ?? packWordSize(title);
  const pieces = named ?? (unknownPack.test(title) ? null : 1);
  if (!pieces) return null;
  const measure = ['mass', 'volume'].includes(structured?.family) ? structured : facts.get('mass') ?? facts.get('volume');
  const sized = (family, minimum, maximum) => measure?.family === family &&
    [measure.amountBase / pieces, ...(facts.has('count') ? [] : [measure.amountBase])].some(size => size >= minimum && size <= maximum);
  const drinkForOne = smallDrink.test(wording) && !sized('volume', 501, 5000);
  const fits = {
    loaf: () => sized('mass', 250, 2000) || (!measure && pieces === 1),
    can: () => sized('mass', 40, 1000) && !frozen.test(title),
    bottle: () => sized('mass', 100, 2000) ||
      (sized('volume', 100, 5000) && !milk.test(wording) && !drinkForOne),
    bag: () => sized('mass', 10, 25_000),
    carton: () => sized('volume', 100, 2000) && !milk.test(wording) && !drinkForOne,
    // A named count of baking paper is its sheets, and toilet paper often hides its number of rolls.
    roll: () => pieces === 1 && !measure && !facts.has('count') && !paperRoll.test(wording)
  }[container];
  return fits?.() ? pieces : null;
}

function nameFacts(name, item, structured) {
  // Blanks keep every other match at its place in the name.
  const title = normalizedText(name).replace(nutrientAmount, amount => ' '.repeat(amount.length));
  const entries = [];
  const occupied = [];
  const packSize = packWordSize(title);
  let ambiguous = ambiguousQuantity.test(title);
  const overlaps = match => occupied.some(([start, end]) =>
    match.index < end && match.index + match[0].length > start);
  const record = (match, amount, unit, kind, component = null) => {
    const quantity = normalizeAmount(amount, unit);
    if (!quantity) {
      ambiguous = true;
      return;
    }
    const text = title.length === name.length
      ? name.slice(match.index, match.index + match[0].length).trim() : match[0].trim();
    entries.push({ ...quantity, text, kind, component, container: containerType(unit) });
    if (continuedQuantity.test(title.slice(match.index + match[0].length))) ambiguous = true;
  };

  const recordGlued = match => {
    const pieces = entries.length ? null : gluedMultipack(title.slice(match.index), structured);
    if (!pieces) return false;
    const whole = Object.assign([pieces.text], { index: match.index });
    occupied.push([match.index, match.index + pieces.text.length]);
    record(whole, structured.amountBase, structured.base, 'MULTIPACK_TOTAL', structured.amountBase / pieces.count);
    record(whole, pieces.count, namedContainer(title) ?? 'units', 'MULTIPACK_COUNT');
    return true;
  };

  for (const pattern of [forward, reverse]) {
    for (const match of title.matchAll(pattern)) {
      if (overlaps(match)) continue;
      occupied.push([match.index, match.index + match[0].length]);
      const { count, size, unit, label, trailingLabel } = match.groups;
      let pieces = numeric(count);
      let pieceSize = numeric(size);
      // Stores also write the size first: "קוקה קולה 330*6 מ״ל" is six cans of 330 ml. Tea bags are
      // the exception: "100*2 גרם" is a hundred bags of 2 grams.
      if (pattern === forward && !label && parseUnit(unit) !== countUnit && pieces >= 30 &&
          Number.isInteger(pieceSize) && pieceSize >= 2 && pieceSize <= 12 && !teaBags.test(title)) {
        [pieces, pieceSize] = [pieceSize, pieces];
      }
      // "פיתות 8יח*115" listed as 920 grams is eight pitas of 115 grams.
      if (pattern === reverse && parseUnit(unit) === countUnit && !label && ['mass', 'volume'].includes(structured?.family) &&
          pieces * pieceSize === structured.amountBase) {
        record(match, structured.amountBase, structured.base, 'MULTIPACK_TOTAL', pieces);
        record(match, pieceSize, unit, 'MULTIPACK_COUNT');
        continue;
      }
      const component = normalizeAmount(pieceSize, unit);
      const types = new Set([unit, label, trailingLabel].map(containerType).filter(Boolean));
      if (!Number.isSafeInteger(pieces) || pieces <= 0 || !component || types.size > 1) {
        if (!recordGlued(match)) ambiguous = true;
        continue;
      }
      record(match, pieces * pieceSize, unit, 'MULTIPACK_TOTAL', component.amountBase);
      if (component.family !== 'count') record(match, pieces, types.values().next().value ?? namedContainer(title) ?? 'units', 'MULTIPACK_COUNT');
    }
  }
  for (const match of title.matchAll(unfinishedMultiplier)) {
    if (!overlaps(match) && !recordGlued(match)) ambiguous = true;
  }
  for (const match of title.matchAll(labeledAmount)) {
    if (overlaps(match)) continue;
    const { size, unit } = match.groups;
    // "גולדסטאר 500 פחית" is one 500 ml can and "330 בקבוק שישייה" six bottles: the number is the listed size.
    const isSize = containerType(unit) && ['mass', 'volume'].includes(structured?.family) &&
      numeric(size) * (packSize ?? 1) === structured.amountBase;
    record(match, isSize ? packSize ?? 1 : numeric(size), unit, isSize ? 'NAMED_CONTAINER_SIZE' : 'LABELED_QUANTITY');
  }
  for (const match of title.matchAll(packCount)) {
    if (!overlaps(match)) record(match, numeric(match.groups.prefix ?? match.groups.suffix), 'units', 'EXPLICIT_PACK_COUNT');
  }

  // Unlabeled counts require the named contents at the start of the title.
  // A number mid-name could refer to a model, ingredient or marketing claim.
  const terms = [item?.product, ...(Array.isArray(item?.searchTerms) ? item.searchTerms : [])]
    .filter(term => typeof term === 'string').map(normalizedText)
    .filter(term => /^\p{L}{2,}$/u.test(term))
    // "ביצים" is written "ביצי" before another word: "12 ביצי משק", "30ביצי אומגה3".
    .flatMap(term => /ים$/u.test(term) && term.length > 3 ? [term, term.slice(0, -1)] : [term]);
  if (terms.length) {
    const namedCount = new RegExp(String.raw`^\s*(?<count>${number})\s*(?:${alternatives(terms)})${wordEnd}`, 'u');
    const match = title.match(namedCount);
    if (match && !overlaps(match)) record(match, numeric(match.groups.count), 'units', 'NAMED_CONTENTS_COUNT');
  }

  // "מים 1.5 ליטר שישייה" listed as 9 liters: the size is one bottle and the catalog has the total.
  const sizes = entries.filter(entry => entry.family === structured?.family && ['mass', 'volume'].includes(entry.family));
  const counted = entries.filter(entry => entry.family === 'count');
  // "מים 12 יח 500 מ״ל" listed as 6 liters says the same with a number.
  const pieceCount = packSize ?? (counted.length === 1 ? counted[0].amountBase : null);
  if (pieceCount > 1 && sizes.length === 1 && sizes[0].kind === 'LABELED_QUANTITY' &&
      Math.abs(sizes[0].amountBase * pieceCount - structured.amountBase) < 0.01) {
    if (counted.length === 1 && counted[0].amountBase === pieceCount) counted[0].kind = 'MULTIPACK_COUNT';
    const [size] = sizes;
    Object.assign(size, { component: size.amountBase, amountBase: structured.amountBase, kind: 'MULTIPACK_TOTAL' });
    if (!entries.some(entry => entry.family === 'count')) {
      entries.push({ ...normalizeAmount(packSize, 'units'), text: size.text, kind: 'MULTIPACK_COUNT', component: null,
        container: namedContainer(title) });
    }
  }
  // "מים מינרליים שישייה 1.5" listed as 9 liters, or "טונה רביעיות" as 448 grams: only the total has a unit.
  if (packSize && !sizes.length && !entries.some(entry => entry.family === 'count')) {
    const piece = structured?.amountBase / packSize;
    if ((structured?.family === 'volume' && piece >= 150 && piece <= 2500) || (structured?.family === 'mass' && piece >= 40)) {
      const text = packWords.find(([size]) => size === packSize)[1].exec(title)[0];
      entries.push({ ...structured, text, kind: 'MULTIPACK_TOTAL', component: piece, container: undefined },
        { ...normalizeAmount(packSize, 'units'), text, kind: 'MULTIPACK_COUNT', component: null, container: namedContainer(title) });
    }
  }

  if (!entries.some(entry => entry.family === 'count')) {
    // A standalone singular container can establish one countable item
    // when the catalog or title also provides a package size.
    const containers = [...title.matchAll(singleContainer)];
    const unlabeledPack = /\b(?:multipack|bundle|pack)\b|מארז|חבילה/u.test(title);
    const hasSize = structured !== null || entries.some(entry => entry.family !== 'count');
    if (hasSize && !unlabeledPack && !pluralContainer.test(title) && containers.length === 1) {
      record(containers[0], 1, containers[0].groups.label, 'NAMED_SINGLE_CONTAINER');
    }
  }
  return { title, entries, ambiguous, truncatedCount: /\d\s*י(?![\p{L}\p{N}])/u.test(title) };
}

export function interpretPackage(product, item, requested) {
  const originalPackage = product.package && typeof product.package === 'object'
    ? { ...product.package } : null;
  const structured = normalizeAmount(originalPackage?.quantity, originalPackage?.unit);
  const isWeighted = originalPackage?.isWeighted === true;
  const { title, entries, ambiguous, truncatedCount } = isWeighted
    ? { title: '', entries: [], ambiguous: false, truncatedCount: false }
    : nameFacts(typeof product.name === 'string' ? product.name : '', item, structured);
  const finish = (status, reason, quantity = null, pkg = null) => ({
    originalPackage,
    packageInterpretation: {
      status, reason,
      evidence: entries.map(({ text, amountBase, base, kind, container, component }) => ({
        text, quantity: amountBase, unit: base, kind,
        ...(container ? { container } : {}),
        ...(component !== null ? { componentQuantity: component } : {})
      }))
    },
    packageAmount: quantity,
    package: pkg
  });
  const skip = reason => finish('AMBIGUOUS', reason);
  const useStructured = (status, reason) => finish(status, reason, structured, {
    quantity: originalPackage.quantity, unit: originalPackage.unit, isWeighted
  });
  if (originalPackage?.isWeighted !== undefined && typeof originalPackage.isWeighted !== 'boolean') {
    return skip('Catalog has an invalid weighted-product indicator.');
  }
  if (isWeighted) {
    if (!structured || structured.family === 'count') {
      return finish('UNKNOWN', 'Weighted offer has no usable listed-price reference weight or volume.');
    }
    return useStructured('WEIGHTED_REFERENCE', 'Structured quantity is the listed-price reference.');
  }
  if (weightedWording.test(normalizedText(product.name))) {
    return skip('Product name indicates a weighted offer but the catalog does not flag it as weighted.');
  }
  if (ambiguous) return skip('Product name contains an unresolved multiplier, range or ambiguous quantity notation.');

  const facts = new Map();
  for (const fact of entries) {
    const existing = facts.get(fact.family);
    if (existing && existing.amountBase !== fact.amountBase) {
      return skip('Product name contains conflicting quantities for the same unit type.');
    }
    if (existing?.container && fact.container && existing.container !== fact.container) {
      return skip('Product name contains conflicting container types.');
    }
    if (!existing || fact.kind === 'MULTIPACK_TOTAL' || (!existing.container && fact.container)) {
      facts.set(fact.family, fact);
    }
  }

  const catalogFact = facts.get(structured?.family);
  const catalogContainer = containerType(originalPackage?.unit);
  if (catalogContainer && catalogFact?.container && catalogContainer !== catalogFact.container) {
    return skip('Structured package container disagrees with the container stated in the product name.');
  }
  const placeholderCount = structured?.family === 'count' && structured.amountBase === 1;
  if (catalogFact && catalogFact.amountBase !== structured.amountBase &&
      !placeholderCount && catalogFact.component !== structured.amountBase) {
    return skip('Structured package quantity disagrees with the quantity stated in the product name.');
  }

  // Prefer the requested dimension when the name supplies independent
  // evidence, e.g. one SKU contains six bottles and three liters in total.
  // A named roll count says more about toilet paper than its total length.
  const family = requested?.family ?? (structured?.family === 'length' && facts.has('count') ? 'count' : structured?.family) ??
    (facts.has('count') && facts.size === 1 ? 'count' : [...facts.keys()].find(key => key !== 'count'));
  const fact = facts.get(family);
  const hasNamedCount = facts.has('count');
  const requestedContainer = containerType(item?.quantity?.unit);
  if (requestedContainer) {
    const documentedContainer = fact?.container ?? catalogContainer;
    // "A carton of eggs" is one sale package of counted items: egg packs never name the carton.
    // Liquids stay strict, because a milk carton and a milk bottle are different products.
    const countedCarton = requestedContainer === 'carton' && !documentedContainer && family === 'count' &&
      (hasNamedCount || structured?.family === 'count');
    if (documentedContainer !== requestedContainer && !countedCarton) {
      const pieces = documentedContainer || truncatedCount ? null : impliedContainerCount(requestedContainer, title, item, structured, facts);
      return pieces
        ? finish('NORMALIZED_FROM_NAME', 'The sale package is the requested container; the product name does not write it.',
          normalizeAmount(pieces, 'units'), { quantity: pieces, unit: 'units', isWeighted: false })
        : finish('UNKNOWN', 'Requested countable form is not confirmed by the package data.');
    }
  }
  if (family === 'count' && placeholderCount && !hasNamedCount && truncatedCount) {
    return skip('Product name has a possible truncated count label.');
  }
  if (fact && family !== 'count') {
    if (structured && structured.family !== 'count' && structured.family !== family &&
        !catalogFact) {
      return skip('Structured and named package measurements use different unit types.');
    }
    if (fact.kind !== 'MULTIPACK_TOTAL' &&
        Math.max(facts.get('count')?.amountBase ?? 0, structured?.family === 'count' ? structured.amountBase : 0) > 1) {
      return skip('Product name does not say whether the measurement applies to each pack or the total.');
    }
  }
  if (structured && structured.family === family && (!fact || structured.amountBase === fact.amountBase)) {
    return useStructured(fact ? 'CATALOG_CONFIRMED' : 'CATALOG_ONLY',
      fact ? 'Explicit quantity wording agrees with structured package data.' : 'Used structured package data.');
  }
  if (fact) {
    return finish('NORMALIZED_FROM_NAME', 'Used explicit package information from the product name.',
      fact, { quantity: fact.amountBase, unit: fact.base, isWeighted: false });
  }
  return finish('UNKNOWN', structured
    ? 'Requested quantity and package units are incompatible.'
    : 'Missing or unsupported package quantity/unit.');
}

/** Check a requested physical quantity per countable item, separate from total size. */
export function corroborateUnitSize(product, item, amount, unit) {
  const unknown = { result: 'UNKNOWN', evidenceSource: 'NONE', evidence: '' };
  const expected = normalizeAmount(amount, unit);
  if (!expected || expected.family === 'count') return unknown;
  const count = interpretPackage(product, item, { family: 'count' });
  if (!count.packageAmount || count.package.isWeighted) return unknown;

  // Compare the total in its own unit family. The count check above already
  // confirms the requested container type independently.
  const measured = interpretPackage(product, { ...item, quantity: { amount, unit } }, expected);
  if (!measured.packageAmount || measured.package.isWeighted) return unknown;
  const named = measured.packageInterpretation.evidence.filter(entry => entry.unit === expected.base);
  const multipack = named.find(entry => entry.kind === 'MULTIPACK_TOTAL');
  if (!multipack && (count.packageAmount.amountBase !== 1 || !containerType(item?.quantity?.unit))) return unknown;

  const observed = multipack?.componentQuantity ?? measured.packageAmount.amountBase;
  const text = multipack?.text ?? named[0]?.text;
  return {
    result: observed === expected.amountBase ? 'MET' : 'CONTRADICTED',
    evidenceSource: text ? 'NAME' : 'PACKAGE',
    evidence: text
      ? (product.name.includes(text) ? text : product.name)
      : `${measured.originalPackage.quantity} ${measured.originalPackage.unit}`
  };
}
