import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import type { Db } from 'mongodb';
import { catalogCodesForSupplierCode, normalizeSupplierQuery, setStoreSearchForTests, siteGroup, supplierSearchCodes } from '@/lib/catalog/supplier-search';
import { buildLiveConfig, VOICE_LANGUAGES } from '@/lib/voice/live-config';
import { audioMimeType, checkTranscribeRateLimit } from '@/lib/voice/transcribe';
import { RateLimitError, ValidationError } from '@/lib/shared/errors';

describe('store website search order', () => {
  after(() => setStoreSearchForTests(null));

  test('Shufersal short codes map to the price list\'s 729 codes', () => {
    assert.deepEqual(catalogCodesForSupplierCode('shufersal', 'P_3107216'), ['3107216', '7290003107216']);
    assert.deepEqual(catalogCodesForSupplierCode('shufersal', 'P_7290020078193'), ['7290020078193']);
    assert.deepEqual(catalogCodesForSupplierCode('rami_levy', '7290015834162'), ['7290015834162']);
    assert.deepEqual(catalogCodesForSupplierCode('shufersal', 'P_abc'), []);
  });

  test('queries are normalized and positions are grouped so promotions do not lead', () => {
    assert.equal(normalizeSupplierQuery('  קמח   לבן '), 'קמח לבן');
    assert.equal(siteGroup(0), 0);
    assert.equal(siteGroup(7), 0);
    assert.equal(siteGroup(8), 1);
    assert.equal(siteGroup(undefined), Number.POSITIVE_INFINITY);
  });

  test('searches go to the store with the normalized words; unknown retailers are not searched', async () => {
    const calls: string[] = [];
    setStoreSearchForTests(async (retailer, query) => { calls.push(`${retailer}|${query}`); return ['P_1']; });
    const db = {} as Db;
    assert.deepEqual(await supplierSearchCodes(db, 'shufersal', ' קמח  לבן'), ['P_1']);
    assert.deepEqual(await supplierSearchCodes(db, 'victory', 'קמח'), []);
    assert.deepEqual(await supplierSearchCodes(db, 'rami_levy', '   '), []);
    assert.deepEqual(calls, ['shufersal|קמח לבן']);
  });
});

describe('voice recognition is told the customers\' languages', () => {
  test('Live transcription gets hints for all supported languages and grocery words', () => {
    const transcription = buildLiveConfig().inputAudioTranscription!;
    assert.deepEqual(transcription.languageCodes, [...VOICE_LANGUAGES]);
    assert.ok(transcription.languageCodes?.includes('ru-RU'));
    assert.ok(transcription.customVocabulary?.includes('תנובה'));
    assert.match(String(buildLiveConfig().systemInstruction), /Never treat the speech as Spanish/u);
  });

  test('voice search accepts browser recording formats only and is rate limited', () => {
    assert.equal(audioMimeType('audio/webm;codecs=opus'), 'audio/webm');
    assert.equal(audioMimeType('audio/mp4'), 'audio/mp4');
    assert.throws(() => audioMimeType('text/plain'), ValidationError);
    assert.throws(() => audioMimeType(null), ValidationError);
    for (let index = 0; index < 40; index++) checkTranscribeRateLimit('voice-test', 1_000);
    assert.throws(() => checkTranscribeRateLimit('voice-test', 1_000), RateLimitError);
  });
});
