import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Db } from 'mongodb';
import type { CatalogRecord } from '@engine/engine-types.mjs';
import { backfillSupplierPhotos, parseRamiLevyOffer, parseShufersalOffer, parseShufersalProductPage,
  supplierPhotoUrl, supplierProducts } from '@/lib/catalog/supplier-products';
import { parseDeliveryFee } from '@/lib/catalog/delivery-fees';

test('reads the real product name and photo from a Shufersal product page', () => {
  const page = `<html><head>
    <meta property="og:title" content="&#1495;&#1500;&#1489; &#1502;&#1508;&#1493;&#1505;&#1496;&#1512;3% | Shufersal">
    <meta property="og:image" content="https://res.cloudinary.com/shufersal/image/upload/f_auto,q_auto/v1551800922/prod/product_images/products_medium/JCY12_M_P_42015_1.png">
  </head><body><h1 class="mainTitle description" itemprop="name">חלב מפוסטר3% מהדרין  שקית</h1></body></html>`;
  assert.deepEqual(parseShufersalProductPage(page), {
    name: 'חלב מפוסטר3% מהדרין שקית',
    imageUrl: 'https://res.cloudinary.com/shufersal/image/upload/f_auto,q_auto/v1551800922/prod/product_images/products_medium/JCY12_M_P_42015_1.png'
  });
});

test('falls back to og:title and refuses images from other hosts', () => {
  const page = `<meta property="og:title" content="&#1495;&#1500;&#1489; 3% | Shufersal"><meta property="og:image" content="https://evil.example/x.png">`;
  assert.deepEqual(parseShufersalProductPage(page), { name: 'חלב 3%', imageUrl: null });
});

test('supplier product pages verify the currency and use explicit availability', () => {
  const page = '<link itemprop="availability" href="https://schema.org/OutOfStock"><span itemprop="price" content="7.35"><span itemprop="priceCurrency" content="ILS">';
  assert.deepEqual(parseShufersalOffer(page), { priceIls: 7.35, stock: 'outOfStock' });
  assert.deepEqual(parseShufersalOffer('<div>7.35 ₪</div>'), { priceIls: null, stock: 'unknown' });
  assert.deepEqual(parseRamiLevyOffer({ price: { price: 7.20 }, available_in: [331, 411] }, 331), { priceIls: 7.2, stock: 'inStock' });
  assert.deepEqual(parseRamiLevyOffer({ available_in: [411] }, 331), { priceIls: null, stock: 'outOfStock' });
  assert.deepEqual(parseRamiLevyOffer({}, 331), { priceIls: null, stock: 'unknown' });
});

test('published delivery fees are extracted independently of unrelated prices', () => {
  assert.equal(parseDeliveryFee('shufersal', '<p>יחויב הלקוח בדמי משלוח בסך <strong>35.90</strong> ש&quot;ח</p>'), 35.9);
  assert.equal(parseDeliveryFee('rami_levy', '<p>עלות המשלוח - 35.90 ש"ח</p>'), 35.9);
  assert.equal(parseDeliveryFee('rami_levy', '<p>35.90 ₪</p>'), null);
});

test('a verified barcode photo serves all four stores when retailer lookups fail', async t => {
  const productCode = '7290000042015';
  const stores = ['shufersal:7290027600007:002:413', 'rami_levy:7290058140886:001:039',
    'keshet_teamim:7290785400000:001:016', 'carrefour:7290055700007:001:530'];
  const records = stores.map(storeKey => ({ _id: `${storeKey}:${productCode}`,
    retailer: storeKey.split(':')[0], productCode, name: 'Milk', package: { isWeighted: false } } as CatalogRecord));
  const [shufersal, ramiLevy, keshet] = records as [CatalogRecord, CatalogRecord, CatalogRecord];
  const weighted = { ...keshet, _id: `${keshet._id}:loose`, package: { ...keshet.package, isWeighted: true } };
  const photos = new Map<string, { _id: string; url: string }>();
  const db = { collection(name: string) {
    return {
      find(filter: { _id: { $in: string[] } }) {
        const rows = name === 'products' ? [...records, weighted] : name === 'product_photos' ? [...photos.values()] : [];
        return { toArray: async () => rows.filter(row => filter._id.$in.includes(row._id)) };
      },
      async bulkWrite(writes: Array<{ updateOne: { filter: { _id: string }; update: { $set: { url: string } } } }>) {
        assert.equal(name, 'product_photos');
        for (const { updateOne: { filter: { _id }, update: { $set: { url } } } } of writes) photos.set(_id, { _id, url });
      }
    };
  } } as unknown as Db;
  const url = 'https://img.rami-levy.co.il/product/7290000042015/small.jpg';
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [
    { barcode: productCode, name: 'Milk', images: { small: `/product/${productCode}/small.jpg` } }
  ] }));
  assert.deepEqual(await backfillSupplierPhotos(db, [ramiLevy]), { lookedUp: 1, saved: 1 });
  assert.deepEqual(await backfillSupplierPhotos(db, records), { lookedUp: 0, saved: 0 });

  fetchMock.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  for (const record of records) assert.equal(await supplierPhotoUrl(db, record._id), url);
  assert.equal(await supplierPhotoUrl(db, weighted._id), null);
  assert.equal(fetchMock.mock.callCount(), 1);

  const cards = await supplierProducts(db, records.map(record => record._id));
  for (const record of records) assert.deepEqual(cards[record._id], {
    name: null, url: null, online: false, imageUrl: url, imageFromSupplier: true
  });
  assert.deepEqual(await supplierProducts(db, [shufersal._id, ramiLevy._id], { fresh: true, signal: AbortSignal.abort() }), {});
});
