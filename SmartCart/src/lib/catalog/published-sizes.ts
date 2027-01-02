// How each price list writes the size of a package, compared on 2027-01-02 with the same barcodes in the
// other lists. The unit stands in UnitQty and again in UnitOfMeasure ("100 גרם"), and lists get either wrong.

export interface PublishedSize {
  quantity: number;
  unit: 'g' | 'kg' | 'ml' | 'l' | 'm' | 'unit';
  /** The list's two units contradict each other, so another list's size for the barcode counts more. */
  doubtful?: true;
}

const UNITS = new Map<string, PublishedSize['unit']>([
  ['גרם', 'g'], ['גרמים', 'g'], ['קילוגרם', 'kg'], ['קילוגרמים', 'kg'], ['ק"ג', 'kg'], ['מיליליטר', 'ml'], ['מיליליטרים', 'ml'], ['מ"ל', 'ml'],
  ['ליטר', 'l'], ['ליטרים', 'l'], ['מטר', 'm'], ['מטרים', 'm'], ['יחידה', 'unit'], ['יחידות', 'unit']
]);
// Victory's list loses the Hebrew letters of UnitOfMeasure and keeps their number: "???¨?? 100" is 100 grams.
const VICTORY_UNITS = new Map<string, PublishedSize['unit']>([
  ['???¨?? 100', 'g'], ['???????????????¨ 100', 'ml'], ['???????¨ 1', 'l'], ['?§?????????¨?? 1', 'kg'], ['???????????× 1', 'unit']
]);

const unitOf = (text: string | undefined) => UNITS.get(text?.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/^[\d\s]+|[\d\s]+$/gu, '').replaceAll('״', '"') ?? '');
/** No shop sells a pack this big. Victory gives cups of 250 ml as "25 litres". */
const LARGEST: Partial<Record<PublishedSize['unit'], number>> = { l: 24, ml: 24_000, kg: 30, g: 30_000 };
const countsOrMeasures = (unit: PublishedSize['unit'] | undefined) => unit && (unit === 'unit' ? 'count' : unit === 'm' ? 'length' : unit === 'g' || unit === 'kg' ? 'mass' : 'volume');

/** The size of a package as its price list gives it, or null when the list does not really say. */
export function publishedSize(retailer: string, row: Record<string, string | undefined>): PublishedSize | null {
  const size = listedSize(retailer, row);
  return size && size.quantity <= (LARGEST[size.unit] ?? Infinity) ? size : null;
}

function listedSize(retailer: string, row: Record<string, string | undefined>): PublishedSize | null {
  const quantity = Number(row.Quantity);
  if (!(Number.isFinite(quantity) && quantity > 0 && quantity <= 1_000_000)) return null;
  const measure = row.UnitOfMeasure?.trim() ?? '';
  const named = unitOf(row.UnitQty), measured = unitOf(measure);
  if (retailer === 'victory') {
    // Its UnitQty says kilograms for every product.
    const unit = VICTORY_UNITS.get(measure) ?? (/^1\s/u.test(measure) ? undefined : measured);
    return unit ? { quantity, unit } : null;
  }
  // "1 kilogram" with the number first is what two systems write for a product without a size.
  if (named === 'kg' && quantity === 1 && /^1(?:\D|$)/u.test(measure.replace(/\p{Cf}/gu, '')) && ['mahsanei_hashuk', 'het_cohen'].includes(retailer)) return null;
  const unit = named ?? measured;
  // Tiv Taam gives two-litre drinks in metres.
  if (!unit || (unit === 'm' && (retailer === 'tiv_taam' || quantity <= 1))) return null;
  if (named && measured && countsOrMeasures(named) !== countsOrMeasures(measured)) {
    // Politzer: eight ice creams as "8 kilograms", a litre as "1 litre" per kilogram, and grams per litre that are grams.
    if (measured === 'unit') return { quantity, unit: 'unit', doubtful: true };
    return { quantity, unit: named, ...(named === 'g' ? {} : { doubtful: true as const }) };
  }
  // "Unknown unit, 275, per 100 pieces" at Politzer is as often 275 grams as 275 pieces.
  if (retailer === 'politzer' && !named && unit === 'unit' && quantity > 1) return { quantity, unit, doubtful: true };
  return { quantity, unit };
}
