import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CatalogRecord, EngineItem } from '@engine/engine-types.mjs';
import { buildMatchPrompt, MATCH_DECLARATION, READING_DECLARATION, type CallModel } from '@engine/smartcart-matcher.mjs';
import { rankCatalogResults } from '@/lib/catalog/search-order';
import { setStoreSearchForTests } from '@/lib/catalog/supplier-search';
import { getSavedReading, saveReading } from '@/lib/db/match-cache.repository';
import { matchItemCandidates, matchItemKey, prepareReading } from '@/lib/shopping/matching';
import { CartPipeline } from '@/lib/shopping/pipeline';
import { withShortIds } from '@/lib/shopping/short-ids';
import { fixtureDb } from '../evaluation/fixture-db';
import { createFakeMatcher } from '../helpers/fake-models';
import { cartItem, STORES } from '../helpers/fixtures';

const inStore = (storeKey: string, productCode: string, name: string, listedPriceIls: number, quantity = 1, unit = 'kg', manufacturer = ''): CatalogRecord => {
  const [retailer, chainId, subChainId, storeId] = storeKey.split(':') as [string, string, string, string];
  return {
    _id: `${storeKey}:${productCode}`, retailer, chainId, subChainId, storeId, productCode, name, ...(manufacturer ? { manufacturer: { name: manufacturer } } : {}),
    package: { quantity, unit, isWeighted: false }, pricing: { listedPriceIls }
  };
};
const itemFor = (product: string, searchTerms = [product]): EngineItem =>
  ({ product, searchTerms, requirements: [], preferences: [], quantity: { amount: 1, unit: 'unit' }, constraintEvidence: [] });

test('likely products come first: their name starts with the word, shares more words, and costs less per kilo', () => {
  const offers = [
    inStore(STORES.ramiLevy, '1', 'שמפו בניחוח תפוח', 1, 500, 'ml'), inStore(STORES.ramiLevy, '2', 'מיץ טבעי סחוט תפוחים', 2, 1, 'l'),
    inStore(STORES.ramiLevy, '3', 'תפוח עץ', 20, 2), inStore(STORES.ramiLevy, '4', 'תפוח', 12), inStore(STORES.ramiLevy, '5', 'תפוח גרנד', 5, 250, 'g'),
    inStore(STORES.ramiLevy, '6', 'תפוח אדמה לבן', 4)
  ];
  const order = (terms: string[], details?: string[]) => rankCatalogResults(offers, terms, details).map(record => record.productCode);
  assert.deepEqual(order(['תפוחים']).slice(0, 3), ['3', '4', '5'], '₪10, ₪12 and ₪20 per kilo, and last the names that only mention it');
  assert.deepEqual(order(['תפוחים'], ['תפוח גרנד'])[0], '5', "the customer's other words count too");
  assert.deepEqual(order(['שמפו', 'ניחוח תפוח'])[0], '1', 'a request for the scent itself is not about fruit');
  assert.deepEqual(order(['תפו"א'])[0], '6', 'a potato is no apple, and its short form asks for it');
});

test('equal products of several stores are checked once, and the answer counts for all of them', async () => {
  const offers = [STORES.shufersal, STORES.ramiLevy].flatMap(store => [inStore(store, '11', 'קמח חיטה לבן 1 ק"ג', 5), inStore(store, '12', 'קמח תופח 1 ק"ג', 4)]);
  const other = inStore(STORES.ramiLevy, '13', 'קמח חיטה לבן 1 ק"ג', 5, 1, 'kg', 'שטיבל');
  const matcher = createFakeMatcher({ identity: (_product, candidate) => candidate.name.includes('לבן') });
  const { db } = fixtureDb([]);
  const outcome = await matchItemCandidates(itemFor('קמח לבן'), [...offers, other], { db, callModel: matcher.callModel, model: 'equal' });
  assert.equal(matcher.stats.candidates, 3, 'another maker is another product');
  assert.deepEqual(outcome.results.matches.map(row => row.product._id), [offers[0]!._id, offers[2]!._id, other._id]);
  assert.deepEqual(outcome.results.rejected.map(row => row.product._id), [offers[1]!._id, offers[3]!._id]);
  assert.equal(outcome.results.totalCandidates, 5);
  // The saved answer also serves a store that was not compared the first time.
  const later = await matchItemCandidates(itemFor('קמח לבן'), [inStore(STORES.shufersal, '99', 'קמח חיטה לבן 1 ק"ג', 6)], { db, callModel: matcher.callModel, model: 'equal' });
  assert.equal(matcher.stats.candidates, 3);
  assert.equal(later.results.matches[0]?.product.productCode, '99');
});

test("Gemini's reading of a request is saved, and read before the products are found", async () => {
  const { db } = fixtureDb([]);
  const item = itemFor('קמח');
  const reading = { wanted: 'Plain flour.', notWanted: ['almond flour'] };
  await saveReading(db, matchItemKey(item, 'saved'), 'saved', reading);
  const prompts: string[] = [];
  const answers: CallModel = async ({ prompt, declaration }) => {
    assert.notEqual(declaration.name, READING_DECLARATION.name, 'the saved reading is used');
    prompts.push(prompt);
    return createFakeMatcher({ identity: () => true }).callModel({ prompt, declaration });
  };
  await matchItemCandidates(item, [inStore(STORES.shufersal, '1', 'קמח', 5)], { db, callModel: answers, model: 'saved' });
  assert.match(prompts[0]!, /Plain flour\./u);

  const early = createFakeMatcher({ identity: () => true });
  await prepareReading(item, { db, callModel: early.callModel, model: 'early' });
  assert.equal(early.stats.readings, 1);
  assert.equal((await getSavedReading(db, matchItemKey(item, 'early')))?.wanted, 'קמח (controlled reading)');
  await matchItemCandidates(item, [inStore(STORES.shufersal, '1', 'קמח', 5)], { db, callModel: early.callModel, model: 'early' });
  assert.equal(early.stats.readings, 1, 'the checks use the reading made before them');
});

test('Gemini sees short product numbers, and its answers come back with the real ids', async () => {
  const products = [inStore(STORES.shufersal, '12', 'חלב 1%', 5), inStore(STORES.shufersal, '123', 'חלב 3%', 6)];
  const retry = `\nCorrect these IDs:\n${products[1]!._id}: Gemini omitted this product\n`;
  let seen = '';
  const model = withShortIds(async ({ prompt }) => {
    seen = prompt;
    return { requestedProduct: 'milk', decisions: [{ id: 'p2', identity: 'MATCH' }, { id: 'p1', identity: 'NO_MATCH' }, { id: 'p7' }] };
  });
  const answer = await model({ prompt: buildMatchPrompt(itemFor('חלב'), products, retry), declaration: MATCH_DECLARATION }) as { decisions: Array<{ id: string }> };
  assert.ok(!seen.includes(STORES.shufersal));
  assert.match(seen, /p2: Gemini omitted this product/u);
  assert.deepEqual(answer.decisions.map(decision => decision.id), [products[1]!._id, products[0]!._id, 'p7'], 'an unknown number stays wrong, so it is asked again');
  // A question without products passes unchanged.
  await withShortIds(async ({ prompt }) => { assert.equal(prompt, 'hello'); return null; })({ prompt: 'hello', declaration: READING_DECLARATION });
});

test('a store without a fitting product is searched again, with fewer words and through the websites', async t => {
  t.after(() => setStoreSearchForTests(null));
  const queries: string[] = [];
  setStoreSearchForTests(async (retailer, query) => {
    queries.push(`${retailer}: ${query}`);
    return retailer === 'shufersal' && query === 'שוקולד השחר' ? [{ code: '7290000066318', name: 'ממרח השחר העולה' }] : [];
  });
  const { db } = fixtureDb([
    inStore(STORES.shufersal, '1', 'לחמניות המבורגר 6 יח', 12, 6, 'unit'), inStore(STORES.ramiLevy, '2', 'לחמניה לבורגר 4 יח', 9, 4, 'unit'),
    inStore(STORES.ramiLevy, '3', 'המבורגר בקר 500 גרם', 30, 500, 'g'),
    inStore(STORES.shufersal, '7290000066318', 'שוקולד השחר העולה 400 גרם', 12, 400, 'g'), inStore(STORES.ramiLevy, '7290000066318', 'ממרח השחר 400 גרם', 11, 400, 'g')
  ]);
  const matcher = createFakeMatcher({ identity: (product, candidate) => product === 'לחמניות המבורגר' ? candidate.name.startsWith('לחמני') : candidate.name.includes('השחר') });
  const pipeline = new CartPipeline({ db, matcher: { callModel: matcher.callModel, model: 'wider' } });
  const stores = [STORES.shufersal, STORES.ramiLevy];
  const codes = async (product: string) => (await pipeline.match(cartItem({ product, searchTerms: [product], quantity: { amount: 1, unit: 'unit' } }), stores)).match.results.matches.map(row => row.product._id.split(':').at(-1));
  assert.deepEqual(await codes('לחמניות המבורגר'), ['1', '2'], 'one word of the request finds it');
  assert.deepEqual(await codes('שוקולד השחר'), ['7290000066318', '7290000066318'], 'the barcode from the website finds it under its other name');
  assert.ok(queries.length > 0);
});
