/**
 * What a product costs today. A store's sale lowers the price of each pack (or kilogram), perhaps only
 * of the first few, or sets one price for several packs together ("2 for ₪20"). Every total in
 * SmartCart comes from here, so a shown price, a basket and its check always agree.
 */

const cents = ils => Math.round(ils * 100);

/** The prices of one pack in cents: today's, and the one without a sale. */
function unitPrices({ listedPriceIls, regularPriceIls }) {
  const unit = cents(listedPriceIls);
  return { unit, regular: Math.max(unit, cents(regularPriceIls ?? listedPriceIls)) };
}

/**
 * pricing: { listedPriceIls, regularPriceIls, saleLimit }. listedPriceIls is the price of one pack today.
 * During a sale regularPriceIls is the price without it, and saleLimit how many packs get the sale
 * price (none: all of them). deals: [{ quantity, totalIls, limit }], limit 0 meaning any number of times.
 * Returns the cents for `count` packs, what they cost without any sale, and the deal that was used.
 */
export function packsPrice(pricing, deals, count) {
  const { unit, regular } = unitPrices(pricing);
  const limit = pricing.saleLimit > 0 ? pricing.saleLimit : Infinity;
  const single = packs => Math.min(packs, limit) * unit + Math.max(0, packs - limit) * regular;
  let best = { cents: single(count), regularCents: count * regular, deal: null, uses: 0 };
  for (const deal of deals ?? []) {
    if (!Number.isInteger(deal.quantity) || deal.quantity < 2 || deal.quantity > count) continue;
    const uses = Math.min(Math.floor(count / deal.quantity), deal.limit || Infinity);
    const total = uses * cents(deal.totalIls) + single(count - uses * deal.quantity);
    if (total < best.cents) best = { ...best, cents: total, deal, uses };
  }
  return best;
}

/**
 * The same for a product sold by weight, priced per reference weight (1 kg). Both amounts are whole
 * thousandths of the same unit, and saleLimit counts reference weights. Cents are rounded half up.
 */
export function weighedPrice(pricing, referenceTicks, ticks) {
  const { unit, regular } = unitPrices(pricing);
  const onSale = pricing.saleLimit > 0 ? Math.min(ticks, pricing.saleLimit * referenceTicks) : ticks;
  const reference = BigInt(referenceTicks);
  const rounded = value => Number((value + reference / 2n) / reference);
  return {
    cents: rounded(BigInt(unit) * BigInt(onSale) + BigInt(regular) * BigInt(ticks - onSale)),
    regularCents: rounded(BigInt(regular) * BigInt(ticks))
  };
}
