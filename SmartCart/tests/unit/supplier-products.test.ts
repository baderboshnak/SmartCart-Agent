import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseShufersalProductPage } from '@/lib/catalog/supplier-products';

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
