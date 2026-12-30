import { isStoreRetailer, STORE_CART_URLS } from '@/lib/checkout/types';

interface WizStoreRetailer {
  chain: string;
  storefront: string;
  /**
   * The link opens a list that the customer adds to the cart. On Shufersal's site (checked in December 2026)
   * a product already in the cart keeps its quantity there and cannot be added again, and no link removes one.
   */
  reviewList?: true;
  replacesCart?: true;
  reviewUnconfirmed?: true;
}

const retailers: Readonly<Record<string, WizStoreRetailer>> = {
  shufersal: { chain: 'שופרסל', storefront: 'www.shufersal.co.il', reviewList: true },
  rami_levy: { chain: 'רמי לוי', storefront: 'www.rami-levy.co.il', replacesCart: true },
  keshet_teamim: { chain: 'קשת טעמים', storefront: 'www.keshet-teamim.co.il', reviewUnconfirmed: true },
  carrefour: { chain: 'קרפור', storefront: 'www.carrefour.co.il', reviewUnconfirmed: true },
  bitan: { chain: 'ביתן', storefront: 'www.ybitan.co.il' },
  quik: { chain: 'קוויק', storefront: 'quik.co.il' },
  victory: { chain: 'ויקטורי', storefront: 'www.victoryonline.co.il' },
  tiv_taam: { chain: 'טיב טעם', storefront: 'www.tivtaam.co.il' },
  mahsanei_hashuk: { chain: 'מחסני השוק', storefront: 'www.mck.co.il' },
  shuk_hayir: { chain: 'שוק העיר', storefront: 'www.shukcity.co.il' },
  super_sapir: { chain: 'סופר ספיר', storefront: 'supersapir.co.il' },
  super_yuda: { chain: 'סופר יודה', storefront: 'www.yuda.co.il' },
  politzer: { chain: 'פוליצר', storefront: 'www.politzer-c.co.il' },
  het_cohen: { chain: 'ח. כהן', storefront: 'www.hipercohen.co.il' },
  fresh_market: { chain: 'פרשמרקט', storefront: 'www.freshmarket.co.il' }
};

export function wizStoreRetailer(retailer: string): WizStoreRetailer | undefined {
  return Object.hasOwn(retailers, retailer) ? retailers[retailer] : undefined;
}

/** The retailer's regular shopping page, without a basket import in the URL. */
export function retailerCartUrl(retailer: string): string | undefined {
  if (isStoreRetailer(retailer)) return STORE_CART_URLS[retailer];
  const store = wizStoreRetailer(retailer);
  return store ? `https://${store.storefront}/` : undefined;
}
