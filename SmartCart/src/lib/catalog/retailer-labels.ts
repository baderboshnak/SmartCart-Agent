export const RETAILER_LABELS = {
  shufersal: 'Shufersal',
  rami_levy: 'Rami Levy',
  keshet_teamim: 'Keshet Teamim',
  carrefour: 'Carrefour',
  bitan: 'Bitan',
  quik: 'Quik',
  victory: 'Victory',
  tiv_taam: 'Tiv Taam',
  mahsanei_hashuk: 'Mahsanei Hashuk',
  shuk_hayir: 'Shuk Hayir',
  super_sapir: 'Super Sapir',
  super_yuda: 'Super Yuda',
  politzer: 'Politzer',
  het_cohen: 'H. Cohen',
  fresh_market: 'Freshmarket'
} as const;

export type RetailerLabelKey = keyof typeof RETAILER_LABELS;
