/**
 * Opt-in voice test with REAL recorded speech and REAL Gemini calls (this spends Gemini credits).
 *   npx tsx scripts/live-voice-audio.ts first.wav second.wav --allow-live --cleanup [--language he] [--db name] [--debug]
 *
 * Runs the browser's own VoiceSession in Node. Only the microphone, the speaker and the token
 * endpoint are replaced: each WAV file (mono, 16-bit PCM) is spoken as one turn of the same
 * conversation, with silence in between, exactly like an open microphone. The shopping tool is
 * the real agent and MongoDB.
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Live, type LiveServerMessage, type UsageMetadata } from '@google/genai';
import { runShoppingAgent } from '@/lib/agent/agent';
import { serverModelHealth } from '@/lib/agent/model-pool';
import { VoiceSession, type VoiceState } from '@/lib/client/voice-session';
import { getCart } from '@/lib/db/carts.repository';
import { collections } from '@/lib/db/mongodb';
import { createSession } from '@/lib/db/sessions.repository';
import { parseLanguage } from '@/lib/i18n/language';
import { getAgentModel, getMatcher } from '@/lib/server/services';
import { createTerminalTrace } from '@/lib/server/terminal-trace';
import { toCartView } from '@/lib/shopping/cart-view';
import { VOICE_INPUT_RATE, VOICE_OUTPUT_RATE } from '@/lib/voice/constants';
import { normalizeSpokenRequest } from '@/lib/voice/normalize-speech';
import { createVoiceToken } from '@/lib/voice/token';
import { openScriptDatabase, parseArgs, runScript, stringFlag } from './lib/cli';

const FRAME = VOICE_INPUT_RATE / 10;
const TURN_TIMEOUT_MS = 150_000;
/** Gemini Live prices per million tokens: audio in, text in, audio out, text out. */
const PRICE = { audioIn: 3, textIn: 0.75, audioOut: 12, textOut: 4.5 };

/** Mono 16-bit PCM samples of a WAV file at the microphone rate Live expects. */
function readWav(wav: Buffer): Float32Array {
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Expected a WAV file.');
  let rate = 0;
  let pcm: Buffer | undefined;
  for (let cursor = 12; cursor + 8 <= wav.length;) {
    const name = wav.toString('ascii', cursor, cursor + 4);
    const size = wav.readUInt32LE(cursor + 4);
    const start = cursor + 8;
    if (name === 'fmt ') {
      if (wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 1 || wav.readUInt16LE(start + 14) !== 16) throw new Error('Expected mono, 16-bit PCM audio.');
      rate = wav.readUInt32LE(start + 4);
    }
    if (name === 'data') pcm = wav.subarray(start, Math.min(wav.length, start + size));
    cursor = start + size + (size % 2);
  }
  if (!pcm || !rate) throw new Error('The WAV file has no audio.');
  const samples = Math.floor(pcm.length / 2);
  const output = new Float32Array(Math.floor(samples * VOICE_INPUT_RATE / rate));
  for (let index = 0; index < output.length; index++) {
    const position = index * rate / VOICE_INPUT_RATE;
    const left = Math.floor(position);
    const right = Math.min(left + 1, samples - 1);
    output[index] = (pcm.readInt16LE(left * 2) * (1 - (position - left)) + pcm.readInt16LE(right * 2) * (position - left)) / 0x8000;
  }
  return output;
}

function liveCost(usage: readonly UsageMetadata[]): number {
  const audio = (details: UsageMetadata['promptTokensDetails']) =>
    (details ?? []).filter(part => part.modality === 'AUDIO').reduce((sum, part) => sum + (part.tokenCount ?? 0), 0);
  return usage.reduce((sum, row) => {
    const input = row.promptTokenCount ?? 0;
    const output = Math.max((row.totalTokenCount ?? 0) - input, 0);
    const audioIn = audio(row.promptTokensDetails);
    const audioOut = audio(row.responseTokensDetails);
    return sum + audioIn * PRICE.audioIn + Math.max(0, input - audioIn) * PRICE.textIn + audioOut * PRICE.audioOut + Math.max(0, output - audioOut) * PRICE.textOut;
  }, 0) / 1_000_000;
}

runScript(async () => {
  const { flags, positional } = parseArgs();
  if (!flags.has('allow-live')) {
    console.error('This script calls the real Gemini API and spends credits. Re-run with --allow-live to confirm.');
    return 2;
  }
  if (!positional.length) throw new Error('Give one or more WAV files, one per spoken turn.');
  const turns = await Promise.all(positional.map(async path => ({ name: basename(path), samples: readWav(await readFile(path)) })));
  const preference = parseLanguage(stringFlag(flags, 'language')) ?? undefined;
  // The app's own environment compares only its active stores; a bare script would search every store.
  Object.assign(process.env, { NODE_ENV: process.env.NODE_ENV ?? 'development' });
  const { client, db } = await openScriptDatabase(stringFlag(flags, 'db'));
  const { session: shopping } = await createSession(db);
  const started = Date.now();
  const say = (text: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)} s] ${text}`);

  // The browser parts VoiceSession uses.
  let microphone: ((event: { data: Float32Array }) => void) | undefined;
  class NodeAudioContext {
    sampleRate = VOICE_INPUT_RATE;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    get currentTime() { return (Date.now() - started) / 1000; }
    async resume() {}
    async close() {}
    createMediaStreamSource() { return this.createGain(); }
    createGain() { return { gain: { value: 1 }, connect: (target: unknown) => target }; }
    createBuffer(_: number, length: number, rate: number) { return { duration: length / rate, getChannelData: () => new Float32Array(length) }; }
    createBufferSource() {
      let timer: NodeJS.Timeout | undefined;
      const source = {
        buffer: null as { duration: number } | null, onended: null as (() => void) | null, connect() {},
        start: (at: number) => { timer = setTimeout(() => source.onended?.(), Math.max(0, at - this.currentTime + (source.buffer?.duration ?? 0)) * 1000); },
        stop() { clearTimeout(timer); }
      };
      return source;
    }
  }
  class NodeWorklet {
    port = { set onmessage(handler: (event: { data: Float32Array }) => void) { microphone = handler; }, close() {} };
    connect(target: unknown) { return target; }
    disconnect() {}
  }
  const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  define('AudioContext', NodeAudioContext);
  define('AudioWorkletNode', NodeWorklet);
  define('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  const realFetch = globalThis.fetch;
  define('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input !== 'string' || !input.startsWith('/api/voice/token')) return realFetch(input, init);
    const current = await collections.sessions(db).findOne({ _id: shopping._id });
    return Response.json({ ...await createVoiceToken(current?.messages ?? [], preference), debug: false });
  });

  // Read token use from the raw messages; VoiceSession does not need it.
  const usage: UsageMetadata[] = [];
  let audioSeconds = 0;
  let transcriptFinished = false;
  let heardAs = '';
  const connect = Live.prototype.connect;
  Live.prototype.connect = function (params) {
    const receive = params.callbacks.onmessage;
    return connect.call(this, { ...params, callbacks: { ...params.callbacks, onmessage: (message: LiveServerMessage) => {
      if (message.usageMetadata?.totalTokenCount) usage.push(message.usageMetadata);
      const heard = message.serverContent?.inputTranscription;
      transcriptFinished ||= Boolean(heard?.finished);
      heardAs = heard?.languageCode ?? heardAs;
      for (const part of message.serverContent?.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) audioSeconds += Buffer.from(part.inlineData.data, 'base64').length / 2 / VOICE_OUTPUT_RATE;
      }
      receive(message);
    } } });
  };

  const speaker = { state: 'idle' as VoiceState };
  let failure = '';
  let spoken = '';
  let heard = '';
  const problems: string[] = [];
  const exchanges: Array<{ userText: string; assistantText: string; usedTool: boolean }> = [];
  const voice = new VoiceSession({
    onState: next => { speaker.state = next; },
    onCaption: caption => { heard = caption.user; spoken = caption.assistant; },
    onError: message => { failure = message; },
    onExchangeComplete: exchange => { exchanges.push(exchange); },
    onToolRequest: async (request, language) => {
      const message = normalizeSpokenRequest(request);
      say(`shopping agent asked (language ${language ?? 'not given'}, heard as ${heardAs || '?'}, transcript finished ${transcriptFinished}): "${message}"`);
      const result = await runShoppingAgent({
        db, sessionId: shopping._id, message, via: 'voice', language,
        model: getAgentModel(), matcher: getMatcher(), signal: new AbortController().signal, trace,
        emit: event => { if (event.type === 'tool.completed') say(`  ${event.tool}: ${event.summary}`); }
      });
      say(`agent answered (${result.status}):\n${result.message.content}`);
      return result.message.content;
    }
  }, preference);
  const trace = flags.has('debug') ? createTerminalTrace('agent', 'on') : undefined;
  const silence = new Float32Array(FRAME);
  const speak = async (frame: Float32Array) => { microphone?.({ data: frame }); await delay(100); };

  try {
    await voice.start();
    if (failure) throw new Error(failure);
    for (const [index, turn] of turns.entries()) {
      const before = exchanges.length;
      const audioBefore = audioSeconds;
      heard = ''; spoken = '';
      say(`\n===== turn ${index + 1}: ${turn.name} (${(turn.samples.length / VOICE_INPUT_RATE).toFixed(1)} s of speech)`);
      for (let offset = 0; offset < turn.samples.length; offset += FRAME) await speak(turn.samples.slice(offset, offset + FRAME));
      const deadline = Date.now() + TURN_TIMEOUT_MS;
      while (!failure && Date.now() < deadline && (exchanges.length === before || speaker.state !== 'listening')) await speak(silence);
      const exchange = exchanges[before];
      say(`heard: "${heard}"`);
      say(`said aloud (${(audioSeconds - audioBefore).toFixed(1)} s): "${spoken}"`);
      if (failure) problems.push(`turn ${index + 1}: ${failure}`);
      else if (!exchange) problems.push(`turn ${index + 1}: no finished exchange within ${TURN_TIMEOUT_MS / 1000} s`);
      else if (!exchange.usedTool) problems.push(`turn ${index + 1}: the shopping agent was never asked`);
      if (failure) break;
    }
    const cart = await getCart(db, shopping._id);
    const view = cart ? toCartView(cart) : null;
    console.log(JSON.stringify({
      cartStatus: view?.status, store: view?.basket?.storeName, totalIls: view?.basket?.totalPriceIls,
      items: view?.items.map(item => `${item.product} ${item.quantityLabel}`), finishedExchanges: exchanges.length, problems
    }, null, 2));
    console.log(`Gemini Live cost ≈ $${liveCost(usage).toFixed(4)}; shopping agent answers per model: ${JSON.stringify(serverModelHealth().usage())}`);
    return problems.length ? 1 : 0;
  } finally {
    await voice.stop();
    Live.prototype.connect = connect;
    if (flags.has('cleanup')) {
      await Promise.all([
        collections.sessions(db).deleteOne({ _id: shopping._id }),
        collections.carts(db).deleteOne({ sessionId: shopping._id }),
        collections.agentRuns(db).deleteMany({ sessionId: shopping._id }),
        collections.shoppingMemory(db).deleteMany({ sessionId: shopping._id })
      ]);
    }
    await client.close();
  }
});
