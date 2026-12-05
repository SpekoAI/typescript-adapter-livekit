import { APIError, initializeLogger } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it } from 'vitest';
import type { WebSocketFactory } from './socket.js';
import { SpekoTTS, type SpekoTTSOptions, streamSentence, ttsFailure } from './tts.js';
import { USER_AGENT } from './version.js';

initializeLogger({ pretty: false, level: 'silent' });

const ROUTER = 'https://router.example.test';

/** Silent 16-bit mono PCM of the requested duration at the requested rate. */
function silentPcm(sampleRate: number, durationMs: number): Uint8Array {
  return new Uint8Array(Math.round((sampleRate * durationMs) / 1000) * 2);
}

interface FakeSocket {
  url: string;
  headers: Record<string, string>;
  readyState: number;
  binaryType: string;
  sent: Record<string, unknown>[];
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  deliver(frame: object): void;
  audio(bytes: Uint8Array): void;
}

/**
 * A router that answers like /v1/tts/stream: opens, then runs `onSend` on each
 * client frame. The default answers configure with session.ready and
 * session.close with the given audio chunks and session.closed.
 */
function fakeRouter(script: (ws: FakeSocket, frame: Record<string, unknown>) => void) {
  const sockets: FakeSocket[] = [];
  const createWebSocket: WebSocketFactory = (url, headers) => {
    const ws: FakeSocket = {
      url,
      headers,
      readyState: 0,
      binaryType: 'blob',
      sent: [],
      send(data) {
        const frame = JSON.parse(data) as Record<string, unknown>;
        ws.sent.push(frame);
        script(ws, frame);
      },
      close() {},
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      deliver(frame) {
        ws.onmessage?.({ data: JSON.stringify(frame) });
      },
      audio(bytes) {
        ws.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      },
    };
    sockets.push(ws);
    setTimeout(() => {
      ws.readyState = 1;
      ws.onopen?.();
    }, 0);
    return ws as unknown as WebSocket;
  };
  return { sockets, createWebSocket };
}

function speaking(chunks: Uint8Array[], ready: object = {}) {
  return (ws: FakeSocket, frame: Record<string, unknown>) => {
    if (frame['type'] === 'session.configure') {
      ws.deliver({ type: 'session.ready', request_id: 'req_1', route: { provider: 'cartesia', model: 'sonic-3' }, ...ready });
    }
    if (frame['type'] === 'session.close') {
      ws.deliver({ type: 'utterance.started', sequence: 1 });
      for (const chunk of chunks) ws.audio(chunk);
      ws.deliver({ type: 'utterance.done', sequence: 1 });
      ws.deliver({ type: 'session.closed', usage: { characters: 11 } });
    }
  };
}

function makeTts(createWebSocket: WebSocketFactory, extra: Partial<SpekoTTSOptions> = {}) {
  return new SpekoTTS({ routerUrl: ROUTER, apiKey: 'sk_test', language: 'en', createWebSocket, ...extra });
}

async function collect(tts: SpekoTTS, text = 'hello there') {
  const out: { frame: AudioFrame; final: boolean }[] = [];
  for await (const audio of tts.synthesize(text)) out.push({ frame: audio.frame, final: audio.final });
  return out;
}

/**
 * The error one sentence's session fails with. (Driven below the framework:
 * @livekit/agents 1.9 leaves a failed ChunkedStream's task rejection unhandled.)
 */
async function failure(createWebSocket: WebSocketFactory, extra: Partial<SpekoTTSOptions> = {}): Promise<unknown> {
  return streamSentence({
    options: { routerUrl: ROUTER, apiKey: 'sk_test', language: 'en', createWebSocket, ...extra },
    sampleRate: extra.sampleRate ?? 24_000,
    text: 'hi',
    requestId: globalThis.crypto.randomUUID(),
    onFrames: () => {},
  }).then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe('SpekoTTS', () => {
  it('opens /v1/tts/stream with auth, the adapter User-Agent and an Idempotency-Key per sentence', async () => {
    const { sockets, createWebSocket } = fakeRouter(speaking([silentPcm(24_000, 20)]));
    const tts = makeTts(createWebSocket);
    await collect(tts);
    await collect(tts);

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.url).toBe('wss://router.example.test/v1/tts/stream');
    expect(sockets[0]!.headers['Authorization']).toBe('Bearer sk_test');
    expect(sockets[0]!.headers['User-Agent']).toBe(USER_AGENT);
    expect(sockets[0]!.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(sockets[0]!.headers['Idempotency-Key']).not.toBe(sockets[1]!.headers['Idempotency-Key']);
  });

  it('configures pcm_s16le mono at the rate, language, arm-only routing, voice and provider options; text only after ready', async () => {
    const { sockets, createWebSocket } = fakeRouter(speaking([silentPcm(16_000, 20)]));
    await collect(
      makeTts(createWebSocket, {
        language: 'es-MX',
        sampleRate: 16_000,
        routing: { mode: 'explicit', provider: 'cartesia', model: 'sonic-3', objective: 'cost' } as never,
        voice: 'v1',
        providerOptions: { cartesia: { speed: 1.1 } },
      }),
      'hola',
    );

    expect(sockets[0]!.sent).toEqual([
      {
        type: 'session.configure',
        audio: { encoding: 'pcm_s16le', sample_rate_hz: 16_000, channels: 1 },
        language: 'es-MX',
        routing: { mode: 'explicit', provider: 'cartesia', model: 'sonic-3' },
        voice: 'v1',
        options: { provider_options: { cartesia: { speed: 1.1 } } },
      },
      { type: 'input.append', text: 'hola' },
      { type: 'input.commit' },
      { type: 'session.close' },
    ]);
  });

  it('omits routing, voice and options when they are not set', async () => {
    const { sockets, createWebSocket } = fakeRouter(speaking([silentPcm(24_000, 20)]));
    await collect(makeTts(createWebSocket));
    const configure = sockets[0]!.sent[0]!;
    expect(configure).not.toHaveProperty('routing');
    expect(configure).not.toHaveProperty('voice');
    expect(configure).not.toHaveProperty('options');
  });

  it('queues 20 ms frames across audio chunks as they arrive and marks only the last final', async () => {
    // 200 ms at 48 kHz in uneven chunks that split frames.
    const pcm = silentPcm(48_000, 200);
    const chunks = [pcm.subarray(0, 1000), pcm.subarray(1000, 9000), pcm.subarray(9000)];
    const { createWebSocket } = fakeRouter(speaking(chunks));
    const frames = await collect(makeTts(createWebSocket, { sampleRate: 48_000 }));

    expect(frames).toHaveLength(10);
    expect(frames.every(({ frame }) => frame.sampleRate === 48_000 && frame.samplesPerChannel === 960)).toBe(true);
    expect(frames.map(({ final }) => final)).toEqual([...Array(9).fill(false), true]);
  });

  it('refuses a session.ready that reports another audio format', async () => {
    const { createWebSocket } = fakeRouter(
      speaking([silentPcm(24_000, 20)], { audio: { encoding: 'pcm_s16le', sample_rate_hz: 16_000, channels: 1 } }),
    );
    const err = await failure(createWebSocket);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).retryable).toBe(false);
  });

  it("follows the router's retryable verdict on an error frame", async () => {
    for (const retryable of [true, false]) {
      const { createWebSocket } = fakeRouter((ws, frame) => {
        if (frame['type'] === 'session.configure') {
          ws.deliver({ type: 'error', error: { code: 'no_route', message: 'none', retryable } });
        }
      });
      const err = await failure(createWebSocket);
      expect(err).toBeInstanceOf(APIError);
      expect((err as APIError).retryable).toBe(retryable);
      expect((err as APIError).message).toMatch(/no_route/);
    }
  });

  it('a drop after audio is retryable for the session, but not once audio was queued for playback', async () => {
    const { createWebSocket } = fakeRouter((ws, frame) => {
      if (frame['type'] === 'session.configure') ws.deliver({ type: 'session.ready', request_id: 'r', route: {} });
      if (frame['type'] === 'session.close') {
        ws.audio(silentPcm(24_000, 100));
        ws.onclose?.({ code: 1006 });
      }
    });
    const err = await failure(createWebSocket);
    expect((err as APIError).retryable).toBe(true);
    expect(ttsFailure(err, true).retryable).toBe(false);
    expect(ttsFailure(err, false).retryable).toBe(true);
  });

  it('a drop before any audio is retryable; a permanent close code is not', async () => {
    for (const [code, retryable] of [
      [1006, true],
      [4401, false],
    ] as const) {
      const { createWebSocket } = fakeRouter((ws, frame) => {
        if (frame['type'] === 'session.configure') ws.onclose?.({ code });
      });
      const err = await failure(createWebSocket);
      expect((err as APIError).retryable, String(code)).toBe(retryable);
    }
  });

  it('turns empty audio into a retryable APIError', async () => {
    const { createWebSocket } = fakeRouter(speaking([]));
    const err = await failure(createWebSocket);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).retryable).toBe(true);
  });

  it('rejects a sample rate outside 8000 to 192000 or not a whole number, and requires language, routerUrl and apiKey', () => {
    const { createWebSocket } = fakeRouter(() => {});
    for (const sampleRate of [7999, 192_001, 22_050.5]) {
      expect(() => makeTts(createWebSocket, { sampleRate })).toThrow(/sampleRate/);
    }
    expect(() => makeTts(createWebSocket, { language: '' })).toThrow(/language is required/);
    expect(() => makeTts(createWebSocket, { routerUrl: '' })).toThrow(/routerUrl/);
    expect(() => makeTts(createWebSocket, { apiKey: '' })).toThrow(/apiKey/);
  });

  it('throws on stream(): it synthesizes one sentence per session', () => {
    const { createWebSocket } = fakeRouter(() => {});
    expect(() => makeTts(createWebSocket).stream()).toThrow(/StreamAdapter/);
  });
});
