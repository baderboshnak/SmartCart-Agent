import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRamiLevyOffer, parseShufersalOffer, parseShufersalProductPage } from '@/lib/catalog/supplier-products';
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
