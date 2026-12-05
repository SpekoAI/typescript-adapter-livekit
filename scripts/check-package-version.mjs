import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { initializeLogger } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { SpekoSTT, VERSION } from '../dist/index.js';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const marker = `${manifest.name}/${manifest.version}`;
console.log('Checking the streaming STT upgrade with an expected synthetic rejection.');
initializeLogger({ pretty: false, level: 'silent' });

assert.equal(VERSION, manifest.version, 'src/version.ts must match package.json');

const calls = [];
const stt = new SpekoSTT({
  speko: {},
  language: 'en',
  streaming: true,
  routerUrl: 'https://adapter-version.invalid',
  apiKey: 'sk_speko_synthetic_version_check',
  reconnect: { maxConsecutive: 0, maxLifetime: 0 },
  createWebSocket: (...args) => {
    calls.push(args);
    const socket = {
      readyState: 3,
      binaryType: 'arraybuffer',
      close() {},
      send() {
        throw new Error('Version check must not send audio');
      },
    };
    setImmediate(() => socket.onclose?.({ code: 1008, reason: 'Synthetic rejection' }));
    return socket;
  },
});
stt.on('error', () => {});
const stream = stt.stream();
// The socket opens once the first audio frame has arrived.
stream.pushFrame(new AudioFrame(new Int16Array(160), 16000, 1, 160));
const deadline = setTimeout(() => {
  throw new Error('Adapter version check did not finish');
}, 2000);
try {
  await stream.next();
  assert.equal(calls.length, 1, 'expected one upgrade');
  const [url, headers] = calls[0];
  assert.equal(url, 'wss://adapter-version.invalid/v1/stt/stream');
  assert.equal(headers.Authorization, 'Bearer sk_speko_synthetic_version_check');
  assert.equal(
    headers['User-Agent'],
    marker,
    'Adapter User-Agent must match package.json',
  );
  assert.match(headers['Idempotency-Key'] ?? '', /^[0-9a-f-]{36}$/, 'every upgrade carries an Idempotency-Key');
} finally {
  clearTimeout(deadline);
  stream.close();
}
console.log(`Adapter request version matches package.json: ${marker}`);
