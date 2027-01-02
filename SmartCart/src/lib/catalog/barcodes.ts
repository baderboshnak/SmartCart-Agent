/** A product code without the leading zeros that some price lists add. */
export const normalizedBarcode = (code: string) => code.replace(/^0+(?=\d)/u, '');

/**
 * The international barcode of a product, or null for a number that only means something in one chain.
 * Chains also number their own goods under the Israeli prefix: 7290000000114 is an eggplant in one
 * and a papaya in another, so that range never counts as a barcode.
 */
export function sharedBarcode(productCode: string): string | null {
  const code = productCode.replace(/^0+/u, '').padStart(13, '0');
  if (!/^\d{13}$/u.test(code) || /^(?:000|02|04|2|729000000)/u.test(code)) return null;
  return [...code].reduce((sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1), 0) % 10 === 0 ? code : null;
}
