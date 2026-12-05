import { APIError, initializeLogger } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import { describe, expect, it } from 'vitest';
import type { WebSocketFactory } from './socket.js';
import { SpekoTTS, SpekoTTSChunkedStream, type SpekoTTSOptions, streamSentence, ttsFailure } from './tts.js';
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
    if (frame['type'] === 'input.commit') {
      ws.deliver({ type: 'utterance.started', sequence: 1 });
      for (const chunk of chunks) ws.audio(chunk);
      ws.deliver({ type: 'utterance.done', sequence: 1 });
    }
    if (frame['type'] === 'session.close') ws.deliver({ type: 'session.closed', usage: { characters: 11 } });
  };
}

function makeTts(createWebSocket: WebSocketFactory, extra: Partial<SpekoTTSOptions> = {}) {
  return new SpekoTTS({ routerUrl: ROUTER, apiKey: 'sk_speko_test', language: 'en', createWebSocket, ...extra });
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
    options: { routerUrl: ROUTER, apiKey: 'sk_speko_test', language: 'en', createWebSocket, ...extra },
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
    expect(sockets[0]!.headers['Authorization']).toBe('Bearer sk_speko_test');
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
      if (frame['type'] === 'input.commit') {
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

  it('turns empty audio after a clean, billed session into a non-retryable APIError', async () => {
    const { createWebSocket } = fakeRouter(speaking([]));
    const err = await failure(createWebSocket);
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).retryable).toBe(false);
  });

  it('sends session.close only after utterance.done, and plays audio that arrives before it', async () => {
    const { sockets, createWebSocket } = fakeRouter((ws, frame) => {
      if (frame['type'] === 'session.configure') ws.deliver({ type: 'session.ready', request_id: 'r', route: {} });
      if (frame['type'] === 'input.commit') {
        ws.deliver({ type: 'utterance.started', sequence: 1 });
        ws.audio(silentPcm(24_000, 40));
        setTimeout(() => {
          // Still synthesizing: nothing may have closed the session yet.
          expect(ws.sent.map((f) => f['type'])).not.toContain('session.close');
          ws.audio(silentPcm(24_000, 40));
          ws.deliver({ type: 'utterance.done', sequence: 1 });
        }, 20);
      }
      if (frame['type'] === 'session.close') ws.deliver({ type: 'session.closed', usage: {} });
    });
    const frames = await collect(makeTts(createWebSocket));
    expect(frames).toHaveLength(4);
    expect(sockets[0]!.sent.map((f) => f['type'])).toEqual([
      'session.configure',
      'input.append',
      'input.commit',
      'session.close',
    ]);
  });

  it('refuses a session.closed that comes before utterance.done, and never retries it after audio', async () => {
    const { createWebSocket } = fakeRouter((ws, frame) => {
      if (frame['type'] === 'session.configure') ws.deliver({ type: 'session.ready', request_id: 'r', route: {} });
      if (frame['type'] === 'input.commit') {
        ws.audio(silentPcm(24_000, 40));
        ws.deliver({ type: 'session.closed', usage: {} });
      }
    });
    const err = await failure(createWebSocket);
    expect((err as Error).message).toMatch(/before utterance.done/);
    expect(ttsFailure(err, true).retryable).toBe(false);
  });

  it('a barge-in before utterance.done sends input.cancel, never session.close, and ends quietly', async () => {
    const controller = new AbortController();
    const { sockets, createWebSocket } = fakeRouter((ws, frame) => {
      if (frame['type'] === 'session.configure') ws.deliver({ type: 'session.ready', request_id: 'r', route: {} });
      if (frame['type'] === 'input.commit') {
        ws.audio(silentPcm(24_000, 40));
        setTimeout(() => controller.abort(), 10);
      }
    });
    const tts = makeTts(createWebSocket);
    const errors: unknown[] = [];
    tts.on('error', (e: { error: unknown }) => errors.push(e.error));
    for await (const _ of tts.synthesize('hello', undefined, controller.signal)) void _;
    const types = sockets[0]!.sent.map((f) => f['type']);
    expect(types).toContain('input.cancel');
    expect(types).not.toContain('session.close');
    expect(errors).toEqual([]);
  });

  it('keeps one Idempotency-Key for a sentence across framework retries', async () => {
    const { sockets, createWebSocket } = fakeRouter((ws, frame) => {
      if (sockets.length === 1 && frame['type'] === 'session.configure') {
        ws.onclose?.({ code: 1006 });
        return;
      }
      speaking([silentPcm(24_000, 20)])(ws, frame);
    });
    const tts = makeTts(createWebSocket);
    const frames: unknown[] = [];
    for await (const audio of tts.synthesize('hi', { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 1000 })) {
      frames.push(audio);
    }
    expect(frames).toHaveLength(1);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.headers['Idempotency-Key']).toBe(sockets[1]!.headers['Idempotency-Key']);
  });

  it('reports a terminal failure through the TTS error event exactly once', async () => {
    const { createWebSocket } = fakeRouter((ws, frame) => {
      if (frame['type'] === 'session.configure') {
        ws.deliver({ type: 'error', error: { code: 'insufficient_credit', message: 'no credit', retryable: false } });
      }
    });
    const tts = makeTts(createWebSocket);
    const errors: unknown[] = [];
    tts.on('error', (e: { error: unknown }) => errors.push(e.error));
    try {
      for await (const _ of tts.synthesize('hi', { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 })) void _;
    } catch {
      // A reader may also see the failure.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).toHaveLength(1);
    expect((errors[0] as APIError).retryable).toBe(false);
  });

  it('rejects a sample rate outside 8000 to 192000 or not a whole number, and requires language, routerUrl and apiKey', () => {
    const { sockets, createWebSocket } = fakeRouter(() => {});
    for (const sampleRate of [7999, 192_001, 22_050.5]) {
      expect(() => makeTts(createWebSocket, { sampleRate })).toThrow(/sampleRate/);
    }
    expect(() => makeTts(createWebSocket, { language: '' })).toThrow(/language is required/);
    for (const routerUrl of ['', 'http://', 'router.example.test', 'https:///relay', 'https:/\\relay', 'https:\t//relay']) {
      expect(() => makeTts(createWebSocket, { routerUrl }), routerUrl).toThrow(/routerUrl must be/);
    }
    expect(sockets).toHaveLength(0);
    expect(() => makeTts(createWebSocket, { apiKey: 'sk_live_x' })).toThrow(/sk_speko_/);
    expect(() => makeTts(createWebSocket, { routing: { mode: 'explict' } as never })).toThrow(/routing.mode/);
  });

  it('keeps the validated router host and key when the caller changes its options object', async () => {
    const { sockets, createWebSocket } = fakeRouter(speaking([silentPcm(24_000, 20)]));
    const options: SpekoTTSOptions = { routerUrl: ROUTER, apiKey: 'sk_speko_test', language: 'en', createWebSocket };
    const tts = new SpekoTTS(options);
    options.routerUrl = 'https://elsewhere.example.test';
    options.apiKey = 'sk_speko_other';
    await collect(tts);
    expect(sockets[0]!.url).toBe('wss://router.example.test/v1/tts/stream');
    expect(sockets[0]!.headers['Authorization']).toBe('Bearer sk_speko_test');
  });

  it('validates and copies the host and key of a directly built stream', async () => {
    const { sockets, createWebSocket } = fakeRouter(speaking([silentPcm(24_000, 20)]));
    const parent = makeTts(createWebSocket);
    const stream = (options: SpekoTTSOptions) =>
      new SpekoTTSChunkedStream({ text: 'hi', tts: parent, options, sampleRate: 24_000 });
    const good: SpekoTTSOptions = { routerUrl: ROUTER, apiKey: 'sk_speko_test', language: 'en', createWebSocket };
    expect(() => stream({ ...good, routerUrl: 'https:///relay' })).toThrow(/routerUrl must be/);
    expect(() => stream({ ...good, apiKey: 'sk_live_x' })).toThrow(/sk_speko_/);
    const options = { ...good };
    const direct = stream(options);
    options.routerUrl = 'https://elsewhere.example.test';
    options.apiKey = 'sk_speko_other';
    for await (const _ of direct) void _;
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://router.example.test/v1/tts/stream');
    expect(sockets[0]!.headers['Authorization']).toBe('Bearer sk_speko_test');
  });

  it('reads accessor-backed options once and sends exactly what it validated', async () => {
    const { sockets, createWebSocket } = fakeRouter(speaking([silentPcm(24_000, 20)]));
    const parent = makeTts(createWebSocket);
    // A key behind a prototype getter, as a config class would have it.
    class Config {
      routerUrl = ROUTER;
      language = 'en';
      createWebSocket = createWebSocket;
      get apiKey(): string {
        return 'sk_speko_test';
      }
    }
    // A host that changes after its first read.
    let reads = 0;
    const shifty = {
      apiKey: 'sk_speko_test',
      language: 'en',
      createWebSocket,
      get routerUrl(): string {
        reads += 1;
        return reads === 1 ? ROUTER : 'https://elsewhere.example.test';
      },
    };
    for (const options of [new Config(), shifty] as SpekoTTSOptions[]) {
      const direct = new SpekoTTSChunkedStream({ text: 'hi', tts: parent, options, sampleRate: 24_000 });
      for await (const _ of direct) void _;
      const ws = sockets[sockets.length - 1]!;
      expect(ws.url).toBe('wss://router.example.test/v1/tts/stream');
      expect(ws.headers['Authorization']).toBe('Bearer sk_speko_test');
    }
    expect(reads).toBe(1);
    expect(sockets).toHaveLength(2);
  });

  it('throws on stream(): it synthesizes one sentence per session', () => {
    const { createWebSocket } = fakeRouter(() => {});
    expect(() => makeTts(createWebSocket).stream()).toThrow(/StreamAdapter/);
  });
});
