interface WizStoreRetailer {
  chain: string;
  storefront: string;
  reviewList?: true;
  replacesCart?: true;
}

const retailers: Readonly<Record<string, WizStoreRetailer>> = {
  shufersal: { chain: 'שופרסל', storefront: 'www.shufersal.co.il', reviewList: true },
  rami_levy: { chain: 'רמי לוי', storefront: 'www.rami-levy.co.il', replacesCart: true },
  keshet_teamim: { chain: 'קשת טעמים', storefront: 'www.keshet-teamim.co.il' },
  carrefour: { chain: 'קרפור', storefront: 'www.carrefour.co.il' },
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
