import { APITimeoutError, initializeLogger, stt } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import type { Speko, TranscribeOptions, TranscribeResult } from '@spekoai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseWav } from './audio.js';
import {
  buildSttErrorEvent,
  DEFAULT_RECONNECT_POLICY,
  reconnectBackoffMs,
  SpekoSpeechStream,
  SpekoSTT,
  type WebSocketFactory,
} from './stt.js';
import { USER_AGENT } from './version.js';

const ROUTER = 'https://router.example.test';
const KEY = 'sk_speko_test';

function transcribeResult(overrides: Partial<TranscribeResult> = {}): TranscribeResult {
  return {
    text: 'hello world',
    segments: [
      { text: 'hello', start_ms: 100, end_ms: 400 },
      { text: 'world', start_ms: 400, end_ms: 900 },
    ],
    route: { provider: 'deepgram', model: 'nova-3', region: 'us', attempt_id: 'att_1' },
    usage: { duration_ms: 1000 },
    ...overrides,
  };
}

function makeFakeSpeko(result: TranscribeResult = transcribeResult()) {
  const transcribe = vi.fn<(audio: Uint8Array, options: TranscribeOptions) => Promise<TranscribeResult>>(
    async () => result,
  );
  return { speko: { transcribe } as unknown as Speko, transcribe };
}

function makeFrame(sampleRate = 16000): AudioFrame {
  const samples = new Int16Array([0, 1000, -1000, 2000, -2000, 0, 500, -500]);
  return new AudioFrame(samples, sampleRate, 1, samples.length);
}

/** 100 ms of 16 kHz mono silence. */
function speechFrame(): AudioFrame {
  return new AudioFrame(new Int16Array(1600), 16_000, 1, 1600);
}

/** Calls a protected method the framework normally drives. */
function recognize(sttImpl: SpekoSTT, frame: AudioFrame, signal?: AbortSignal): Promise<stt.SpeechEvent> {
  return (
    sttImpl as unknown as { _recognize(f: AudioFrame, s?: AbortSignal): Promise<stt.SpeechEvent> }
  )._recognize(frame, signal);
}

describe('SpekoSTT batch', () => {
  beforeEach(() => initializeLogger({ pretty: false, level: 'silent' }));

  it('uploads one WAV with the language and routing, and maps segments to times', async () => {
    const { speko, transcribe } = makeFakeSpeko();
    const sttImpl = new SpekoSTT({
      speko,
      language: 'es-MX',
      routing: { mode: 'explicit', provider: 'deepgram', model: 'nova-3' },
    });
    expect(sttImpl.capabilities.streaming).toBe(false);

    const event = await recognize(sttImpl, makeFrame());

    expect(transcribe).toHaveBeenCalledTimes(1);
    const [wav, options] = transcribe.mock.calls[0]!;
    expect(parseWav(wav).sampleRate).toBe(16000);
    expect(options).toEqual({
      language: 'es-MX',
      routing: { mode: 'explicit', provider: 'deepgram', model: 'nova-3' },
    });
    expect(event.type).toBe(stt.SpeechEventType.FINAL_TRANSCRIPT);
    expect(event.alternatives?.[0]).toMatchObject({ text: 'hello world', startTime: 0.1, endTime: 0.9, confidence: 1 });
  });

  it('reports 0/0 times when the router returns no segments', async () => {
    const { speko } = makeFakeSpeko(transcribeResult({ segments: undefined }));
    const event = await recognize(new SpekoSTT({ speko, language: 'en' }), makeFrame());
    expect(event.alternatives?.[0]).toMatchObject({ startTime: 0, endTime: 0 });
  });

  it('forwards the abort signal', async () => {
    const { speko, transcribe } = makeFakeSpeko();
    const controller = new AbortController();
    await recognize(new SpekoSTT({ speko, language: 'en' }), makeFrame(), controller.signal);
    expect(transcribe.mock.calls[0]![1].signal).toBe(controller.signal);
  });

  it('classifies an SDK deadline under a live signal as a timeout and reports it as a recoverable STT error', async () => {
    const { speko, transcribe } = makeFakeSpeko();
    transcribe.mockRejectedValueOnce(new DOMException('This operation was aborted', 'AbortError'));
    const sttImpl = new SpekoSTT({ speko, language: 'en' });
    const errors: { error: Error; recoverable: boolean }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const err = await recognize(sttImpl, makeFrame(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APITimeoutError);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toBe(err);
    expect(errors[0]!.recoverable).toBe(true);
  });

  it('forwards opted-in native batch options', async () => {
    const { speko, transcribe } = makeFakeSpeko();
    const adapter = new SpekoSTT({
      speko, language: 'en', keywords: ['Speko'], diarization: true, wordTimestamps: true,
    });
    expect(adapter.capabilities.alignedTranscript).toBe('word');
    await recognize(adapter, makeFrame());
    expect(transcribe.mock.calls[0]?.[1]?.options).toEqual({
      keywords: ['Speko'], diarization: true, word_timestamps: true,
    });
  });

  it('throws a clear error when stream() is called directly', () => {
    const { speko } = makeFakeSpeko();
    expect(() => new SpekoSTT({ speko, language: 'en' }).stream()).toThrow(/StreamAdapter/);
  });

  it('requires a language', () => {
    const { speko } = makeFakeSpeko();
    expect(() => new SpekoSTT({ speko, language: '' })).toThrow(/language is required/);
  });
});

describe('SpekoSTT streaming construction', () => {
  beforeEach(() => initializeLogger({ pretty: false, level: 'silent' }));

  it('declares streaming with interim results and no word alignment', () => {
    const { speko } = makeFakeSpeko();
    const sttImpl = new SpekoSTT({ speko, language: 'en', streaming: true, routerUrl: ROUTER, apiKey: KEY });
    expect(sttImpl.capabilities).toMatchObject({ streaming: true, interimResults: true, alignedTranscript: false });
  });

  it('refuses a router host or key the socket must not use, and an unknown routing mode', () => {
    const { speko } = makeFakeSpeko();
    const base = { speko, language: 'en', streaming: true as const };
    for (const routerUrl of ['http://', 'router.example.test', 'ftp://router.example.test', 'https:///relay', 'https:/\\relay', 'https:\t//relay', 'https://router.example.test\n']) {
      expect(() => new SpekoSTT({ ...base, routerUrl, apiKey: KEY }), routerUrl).toThrow(/routerUrl must be/);
    }
    expect(() => new SpekoSTT({ ...base, routerUrl: ROUTER, apiKey: 'sk_live_x' })).toThrow(/sk_speko_/);
    expect(
      () => new SpekoSTT({ ...base, routerUrl: ROUTER, apiKey: KEY, routing: { mode: 'explict' } as never }),
    ).toThrow(/routing.mode/);
    expect(() => new SpekoSTT({ speko, language: 'en', routing: { mode: 'explicit' } as never })).toThrow(
      /needs a model/,
    );
  });

  it('requires routerUrl and apiKey', () => {
    const { speko } = makeFakeSpeko();
    expect(() => new SpekoSTT({ speko, language: 'en', streaming: true, apiKey: KEY })).toThrow(/routerUrl/);
    expect(() => new SpekoSTT({ speko, language: 'en', streaming: true, routerUrl: ROUTER })).toThrow(/apiKey/);
  });
});

describe('reconnectBackoffMs', () => {
  const policy = { baseDelayMs: 250, maxDelayMs: 5000 };

  it('grows exponentially and stays within the full-jitter band [exp/2, exp]', () => {
    expect(reconnectBackoffMs(1, policy, () => 0)).toBe(125);
    expect(reconnectBackoffMs(1, policy, () => 1)).toBe(250);
    expect(reconnectBackoffMs(3, policy, () => 0)).toBe(500);
    expect(reconnectBackoffMs(3, policy, () => 1)).toBe(1000);
  });

  it('caps at maxDelayMs no matter how high the attempt count', () => {
    expect(reconnectBackoffMs(50, policy, () => 1)).toBe(5000);
  });
});

describe('buildSttErrorEvent', () => {
  it('builds a recoverable:false stt_error event the AgentSession can observe', () => {
    const error = new Error('gone');
    const event = buildSttErrorEvent('speko.SpeechStream', error);
    expect(event).toMatchObject({ type: 'stt_error', label: 'speko.SpeechStream', error, recoverable: false });
    expect(Number.isFinite(event.timestamp)).toBe(true);
  });
});

// --- streaming socket ---------------------------------------------------------

interface FakeSocket {
  url: string;
  headers: Record<string, string>;
  binaryType: string;
  readyState: number;
  /** Text frames the stream sent, parsed. */
  texts: Record<string, unknown>[];
  /** Binary audio frames the stream sent. */
  audio: Uint8Array[];
  send(data: unknown): void;
  close(): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  /** Open the socket (next tick). */
  open(): void;
  /** Deliver a router frame. */
  deliver(frame: object): void;
}

function fakeSocket(url: string, headers: Record<string, string>): FakeSocket {
  const ws: FakeSocket = {
    url,
    headers,
    binaryType: 'blob',
    readyState: 0,
    texts: [],
    audio: [],
    send(data) {
      if (typeof data === 'string') ws.texts.push(JSON.parse(data) as Record<string, unknown>);
      else ws.audio.push(data as Uint8Array);
    },
    close() {},
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    open() {
      ws.readyState = 1;
      ws.onopen?.();
    },
    deliver(frame) {
      ws.onmessage?.({ data: JSON.stringify(frame) });
    },
  };
  return ws;
}

/** A factory that records every socket and runs `script` on each, by attempt number. */
function scriptedFactory(script: (ws: FakeSocket, attempt: number) => void) {
  const sockets: FakeSocket[] = [];
  const createWebSocket: WebSocketFactory = (url, headers) => {
    const ws = fakeSocket(url, headers);
    sockets.push(ws);
    const attempt = sockets.length;
    setTimeout(() => script(ws, attempt), 0);
    return ws as unknown as WebSocket;
  };
  return { sockets, createWebSocket };
}

/** Answers session.configure with session.ready. */
function readyOnConfigure(ws: FakeSocket, after?: (ws: FakeSocket) => void) {
  const send = ws.send;
  ws.send = (data) => {
    send(data);
    if (typeof data === 'string' && (JSON.parse(data) as { type?: string }).type === 'session.configure') {
      ws.deliver({ type: 'session.ready' });
      after?.(ws);
    }
  };
}

const fastReconnect = {
  baseDelayMs: 1,
  maxDelayMs: 2,
  maxConsecutive: 2,
  healthyMs: 1_000_000,
  openTimeoutMs: 200,
};

describe('SpekoSpeechStream', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    initializeLogger({ pretty: false, level: 'fatal' });
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    errSpy.mockRestore();
    infoSpy.mockRestore();
    warnSpy.mockRestore();
    delete process.env.SPEKO_STT_FLUSH_ENDPOINT;
  });

  function makeStt(extra: Partial<ConstructorParameters<typeof SpekoSTT>[0]> = {}) {
    return new SpekoSTT({
      speko: makeFakeSpeko().speko,
      language: 'en',
      streaming: true,
      routerUrl: ROUTER,
      apiKey: KEY,
      ...extra,
    });
  }

  function makeStream(
    createWebSocket: WebSocketFactory,
    extra: Partial<ConstructorParameters<typeof SpekoSpeechStream>[1]> = {},
    sttImpl = makeStt(),
  ) {
    return new SpekoSpeechStream(sttImpl, {
      routerUrl: ROUTER,
      apiKey: KEY,
      language: 'en',
      routing: undefined,
      keywords: undefined,
      createWebSocket,
      reconnect: fastReconnect,
      ...extra,
    });
  }

  function collect(stream: SpekoSpeechStream) {
    const got: stt.SpeechEvent[] = [];
    const done = (async () => {
      for await (const ev of stream) got.push(ev);
    })();
    return { got, done };
  }

  const finals = (got: stt.SpeechEvent[]) => got.filter((e) => e.type === stt.SpeechEventType.FINAL_TRANSCRIPT);

  it('preserves a class-backed provider allowlist on the outgoing stream', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => { readyOnConfigure(ws); ws.open(); });
    class RoutingConfig {
      readonly mode = 'auto' as const;
      get allow_providers() { return ['soniox']; }
    }
    const stream = makeStt({ createWebSocket, routing: new RoutingConfig(), keywords: ['Speko'] }).stream();
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[0]?.texts[0]).toMatchObject({
      routing: { mode: 'auto', allow_providers: ['soniox'], deny_providers: ['deepgram'] },
    }));
    stream.close();
  });

  it('configures the stream with the same diarization value it checked', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => { readyOnConfigure(ws); ws.open(); });
    let reads = 0;
    const adapter = new SpekoSTT({
      speko: makeFakeSpeko().speko, language: 'en', streaming: true, routerUrl: ROUTER, apiKey: KEY, createWebSocket,
      routing: { mode: 'explicit', provider: 'deepgram', model: 'nova-3' },
      get diarization() { return ++reads > 1; },
    });
    const stream = adapter.stream();
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[0]?.texts[0]?.['type']).toBe('session.configure'));
    expect(sockets[0]?.texts[0]?.['options']).toBeUndefined();
    expect(reads).toBe(1);
    stream.close();
  });

  it('copies and normalizes the same routing pin it validates before opening the public stream', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => { readyOnConfigure(ws); ws.open(); });
    expect(() => makeStt({ createWebSocket, diarization: true,
      routing: { mode: 'explicit', provider: '', model: 'deepgram/nova-3' } })).toThrow(/priced route/);
    expect(() => makeStt({ createWebSocket, languageIdentification: true,
      routing: { mode: 'explicit', provider: 'soniox', model: 'soniox/other/stt-rt-v6' } })).toThrow(/explicit Soniox/);
    const routing = { mode: 'explicit' as const, provider: '', model: 'soniox/stt-rt-v6' };
    const keywords = ['Speko'];
    const adapter = makeStt({ createWebSocket, routing, keywords, languageIdentification: true });
    routing.model = 'deepgram/nova-3';
    keywords.push('changed');
    const stream = adapter.stream();
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[0]?.texts[0]).toMatchObject({
      type: 'session.configure', routing: { mode: 'explicit', provider: 'soniox', model: 'stt-rt-v6' },
      options: { keywords: ['Speko'], language_identification: true },
    }), { timeout: 2000, interval: 5 });
    stream.close();
  });

  it('opens /v1/stt/stream with auth, the adapter User-Agent and a new Idempotency-Key per connection', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws, attempt) => {
      if (attempt === 1) ws.onclose?.({ code: 1006 });
      else ws.open();
    });
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, maxConsecutive: 5 } });
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(sockets.length).toBe(2), { timeout: 2000, interval: 5 });
    expect(sockets[0]!.url).toBe('wss://router.example.test/v1/stt/stream');
    expect(sockets[0]!.headers['Authorization']).toBe(`Bearer ${KEY}`);
    expect(sockets[0]!.headers['User-Agent']).toBe(USER_AGENT);
    const keys = sockets.map((ws) => ws.headers['Idempotency-Key']);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(keys[1]);
    stream.close();
  });

  it('sends session.configure with the input format, language, arm-only routing and keywords, then audio after session.ready', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws);
      ws.open();
    });
    const stream = makeStream(createWebSocket, {
      language: 'es-MX',
      // A loosely built object: the auto arm's fields only must reach the wire.
      routing: { mode: 'auto', objective: 'latency', provider: 'deepgram' } as never,
      keywords: ['Speko', 'LiveKit'],
    });
    stream.pushFrame(speechFrame());
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(sockets[0]?.audio.length).toBe(2), { timeout: 2000, interval: 5 });
    expect(sockets[0]!.texts[0]).toEqual({
      type: 'session.configure',
      audio: { encoding: 'pcm_s16le', sample_rate_hz: 16_000, channels: 1 },
      language: 'es-MX',
      routing: { mode: 'auto', objective: 'latency' },
      options: { keywords: ['Speko', 'LiveKit'] },
    });
    expect(sockets[0]!.audio[0]!.byteLength).toBe(3200);
    stream.close();
  });

  it('omits routing and options when they are not set', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => ws.open());
    const stream = makeStream(createWebSocket);
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[0]?.texts.length).toBe(1), { timeout: 2000, interval: 5 });
    expect(sockets[0]!.texts[0]).not.toHaveProperty('routing');
    expect(sockets[0]!.texts[0]).not.toHaveProperty('options');
    // No audio before session.ready.
    expect(sockets[0]!.audio).toHaveLength(0);
    stream.close();
  });

  it('maps transcript.delta to interim and transcript.final to final events, with segment times', async () => {
    const { createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws, (s) => {
        s.deliver({ type: 'transcript.delta', text: 'hel' });
        s.deliver({ type: 'usage.updated', usage: { duration_ms: 100 } });
        s.deliver({
          type: 'transcript.final',
          text: 'hello',
          segments: [{ text: 'hello', start_ms: 1500, end_ms: 2000 }],
        });
      });
      ws.open();
    });
    const stream = makeStream(createWebSocket);
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(finals(got)).toHaveLength(1), { timeout: 2000, interval: 5 });
    stream.close();
    await done;

    expect(got.map((e) => e.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    expect(finals(got)[0]!.alternatives?.[0]).toMatchObject({ text: 'hello', startTime: 1.5, endTime: 2, confidence: 1 });
  });

  it('restores live confidence and word timings from the router', async () => {
    const { createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws, (s) => {
        s.deliver({
          type: 'transcript.delta',
          text: 'hel',
          confidence: 0,
          words: [{ text: 'hel', start_ms: 0, end_ms: 40 }],
        });
        s.deliver({
          type: 'transcript.final',
          text: 'hello',
          confidence: 0.7,
          words: [{ text: 'hello', start_ms: 0, end_ms: 120, confidence: 0.8 }, { text: 'untimed' }],
        });
      });
      ws.open();
    });
    const stream = makeStream(createWebSocket);
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(finals(got)).toHaveLength(1), { timeout: 2000, interval: 5 });
    stream.close();
    await done;

    expect(got[1]?.alternatives?.[0]).toMatchObject({ confidence: 0, startTime: 0, endTime: 0.04 });
    expect(finals(got)[0]?.alternatives?.[0]).toMatchObject({
      confidence: 0.7,
      startTime: 0,
      endTime: 0.12,
      words: [{ text: 'hello', startTime: 0, endTime: 0.12, confidence: 0.8 }],
    });
  });

  it('drops an empty final outside speech', async () => {
    const { createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws, (s) => {
        s.deliver({ type: 'transcript.final', text: '' });
        s.deliver({ type: 'transcript.final', text: 'yes' });
      });
      ws.open();
    });
    const stream = makeStream(createWebSocket);
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(finals(got)).toHaveLength(1), { timeout: 2000, interval: 5 });
    stream.close();
    await done;
    expect(finals(got)[0]!.alternatives?.[0]?.text).toBe('yes');
  });

  it('sends input.commit on a flush only when SPEKO_STT_FLUSH_ENDPOINT is on', async () => {
    for (const enabled of [true, false]) {
      if (enabled) process.env.SPEKO_STT_FLUSH_ENDPOINT = 'true';
      else delete process.env.SPEKO_STT_FLUSH_ENDPOINT;
      const { sockets, createWebSocket } = scriptedFactory((ws) => {
        readyOnConfigure(ws);
        ws.open();
      });
      const stream = makeStream(createWebSocket);
      stream.pushFrame(speechFrame());
      await vi.waitFor(() => expect(sockets[0]?.audio.length).toBe(1), { timeout: 2000, interval: 5 });
      stream.flush();
      stream.pushFrame(speechFrame());
      await vi.waitFor(() => expect(sockets[0]?.audio.length).toBe(2), { timeout: 2000, interval: 5 });
      const commits = sockets[0]!.texts.filter((t) => t['type'] === 'input.commit');
      expect(commits).toHaveLength(enabled ? 1 : 0);
      stream.close();
    }
  });

  it('flushActiveStreams reaches streams created via stream() and no-ops once they close', async () => {
    process.env.SPEKO_STT_FLUSH_ENDPOINT = 'true';
    const { sockets, createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws);
      ws.open();
    });
    const sttImpl = makeStt({ createWebSocket, reconnect: fastReconnect });
    const stream = sttImpl.stream();
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[0]?.audio.length).toBe(1), { timeout: 2000, interval: 5 });

    sttImpl.flushActiveStreams();
    stream.pushFrame(speechFrame());
    await vi.waitFor(
      () => expect(sockets[0]!.texts.some((t) => t['type'] === 'input.commit')).toBe(true),
      { timeout: 2000, interval: 5 },
    );
    stream.close();
    expect(() => sttImpl.flushActiveStreams()).not.toThrow();
  });

  it('ends the session with session.close and returns cleanly on session.closed', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => {
      const send = ws.send;
      readyOnConfigure(ws);
      const afterReady = ws.send;
      ws.send = (data) => {
        afterReady(data);
        if (typeof data === 'string' && (JSON.parse(data) as { type?: string }).type === 'session.close') {
          ws.deliver({ type: 'session.closed' });
        }
      };
      void send;
      ws.open();
    });
    const sttImpl = makeStt();
    const errors: unknown[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, {}, sttImpl);
    const { done } = collect(stream);
    stream.pushFrame(speechFrame());
    stream.endInput();

    await done;
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.texts.map((t) => t['type'])).toEqual(['session.configure', 'session.close']);
    expect(errors).toHaveLength(0);
  });

  it('recovers from a transient drop: reconnects and keeps transcribing without an error', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws, attempt) => {
      if (attempt === 1) {
        ws.onclose?.({ code: 1006 });
        return;
      }
      readyOnConfigure(ws, (s) => s.deliver({ type: 'transcript.final', text: 'hello world' }));
      ws.open();
    });
    const sttImpl = makeStt();
    const errors: unknown[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, maxConsecutive: 5 } }, sttImpl);
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(finals(got)).toHaveLength(1), { timeout: 3000, interval: 5 });
    stream.close();
    await done;

    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(errors).toHaveLength(0);
    expect(finals(got)[0]!.alternatives?.[0]?.text).toBe('hello world');
  });

  it('surfaces a recoverable:false error after reconnects are exhausted', async () => {
    const { createWebSocket } = scriptedFactory((ws) => ws.onclose?.({ code: 1006 }));
    const sttImpl = makeStt();
    const errors: { type: string; recoverable: boolean; error: Error }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, {}, sttImpl);
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0), { timeout: 3000, interval: 5 });
    expect(errors[0]).toMatchObject({ type: 'stt_error', recoverable: false });
    expect(errors[0]!.error.message).toMatch(/permanently lost \(exhausted\)/);
    stream.close();
  });

  it('gives up at once on a permanent close code (4401)', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => ws.onclose?.({ code: 4401 }));
    const sttImpl = makeStt();
    const errors: { recoverable: boolean; error: Error }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, maxConsecutive: 5 } }, sttImpl);
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0), { timeout: 3000, interval: 5 });
    expect(errors[0]!.error.message).toMatch(/permanently lost \(permanent\)/);
    expect(sockets).toHaveLength(1);
    stream.close();
  });

  it('gives up at once on a router error frame with retryable:false, and reconnects on retryable:true', async () => {
    for (const retryable of [false, true]) {
      const { sockets, createWebSocket } = scriptedFactory((ws, attempt) => {
        if (attempt > 1) {
          ws.onclose?.({ code: 4401 });
          return;
        }
        readyOnConfigure(ws, (s) =>
          s.deliver({ type: 'error', error: { code: 'insufficient_credit', message: 'no credit', retryable } }),
        );
        ws.open();
      });
      const sttImpl = makeStt();
      const errors: { error: Error }[] = [];
      sttImpl.on('error', (e) => errors.push(e));
      const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, maxConsecutive: 5 } }, sttImpl);
      stream.pushFrame(speechFrame());

      await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0), { timeout: 3000, interval: 5 });
      if (retryable) {
        // Reconnected once; the second socket's 4401 ends it.
        expect(sockets).toHaveLength(2);
      } else {
        expect(sockets).toHaveLength(1);
        expect(errors[0]!.error.message).toMatch(/insufficient_credit/);
      }
      stream.close();
    }
  });

  it('gives up via the lifetime cap when a flap never trips the consecutive budget', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => ws.onclose?.({ code: 1006 }));
    const sttImpl = makeStt();
    const errors: { error: Error }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(
      createWebSocket,
      {
        reconnect: { baseDelayMs: 1, maxDelayMs: 2, maxConsecutive: 1000, healthyMs: 0, openTimeoutMs: 200, maxLifetime: 3 },
      },
      sttImpl,
    );
    stream.pushFrame(speechFrame());

    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0), { timeout: 3000, interval: 5 });
    expect(errors[0]!.error.message).toMatch(/permanently lost \(flapping\)/);
    expect(sockets.length).toBeLessThanOrEqual(5);
    stream.close();
  });

  it('opens no socket before the first audio frame, and none when input ends without audio', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws);
      ws.open();
    });
    const late = makeStream(createWebSocket);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets).toHaveLength(0);
    late.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[0]?.audio.length).toBe(1), { timeout: 2000, interval: 5 });
    expect(sockets[0]!.texts[0]!['type']).toBe('session.configure');
    late.close();

    const silent = makeStream(createWebSocket);
    const { done } = collect(silent);
    silent.endInput();
    await done;
    expect(sockets).toHaveLength(1);
  });

  it('keeps the turn open across an interim final, ending it on the last final', async () => {
    const { createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws, (s) => {
        s.deliver({ type: 'transcript.final', text: 'so the first part', interim: true });
        s.deliver({ type: 'transcript.final', text: 'and the rest' });
      });
      ws.open();
    });
    const stream = makeStream(createWebSocket);
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(finals(got)).toHaveLength(2), { timeout: 2000, interval: 5 });
    stream.close();
    await done;
    expect(got.map((e) => e.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
  });

  it('surfaces a socket lost after the input ended but before session.closed', async () => {
    const { createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws);
      const send = ws.send;
      ws.send = (data) => {
        send(data);
        if (typeof data === 'string' && (JSON.parse(data) as { type?: string }).type === 'session.close') {
          ws.onclose?.({ code: 1006 });
        }
      };
      ws.open();
    });
    const sttImpl = makeStt();
    const errors: { error: Error; recoverable: boolean }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, {}, sttImpl);
    const { done } = collect(stream);
    stream.pushFrame(speechFrame());
    stream.endInput();
    await done;
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error.message).toMatch(/before session.closed/);
  });

  it('reports a router error after the input ended once, without reconnecting', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws);
      const send = ws.send;
      ws.send = (data) => {
        send(data);
        if (typeof data === 'string' && (JSON.parse(data) as { type?: string }).type === 'session.close') {
          ws.deliver({ type: 'error', error: { code: 'provider_error', message: 'no final', retryable: true } });
        }
      };
      ws.open();
    });
    const sttImpl = makeStt();
    const errors: { error: Error }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, maxConsecutive: 5 } }, sttImpl);
    const { done } = collect(stream);
    stream.pushFrame(speechFrame());
    stream.endInput();
    await done;
    expect(sockets).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error.message).toMatch(/provider_error/);
  });

  it('fails and closes a session that accepts session.close and then stays silent', async () => {
    let closes = 0;
    const { sockets, createWebSocket } = scriptedFactory((ws) => {
      ws.close = () => {
        closes += 1;
      };
      readyOnConfigure(ws);
      ws.open();
    });
    const sttImpl = makeStt();
    const errors: { error: Error }[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, responseTimeoutMs: 50 } }, sttImpl);
    const { done } = collect(stream);
    stream.pushFrame(speechFrame());
    stream.endInput();
    await done;
    expect(sockets).toHaveLength(1);
    expect(closes).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error.message).toMatch(/no answer to session.close/);
  });

  it('reconnects on an unanswered input.commit, not on plain silence, and the new connection owns the input', async () => {
    process.env.SPEKO_STT_FLUSH_ENDPOINT = 'true';
    const { sockets, createWebSocket } = scriptedFactory((ws, attempt) => {
      readyOnConfigure(ws);
      if (attempt > 1) {
        const send = ws.send;
        ws.send = (data) => {
          send(data);
          if (typeof data === 'string' && (JSON.parse(data) as { type?: string }).type === 'session.close') {
            ws.deliver({ type: 'session.closed' });
          }
        };
      }
      ws.open();
    });
    const sttImpl = makeStt();
    const errors: unknown[] = [];
    sttImpl.on('error', (e) => errors.push(e));
    const stream = makeStream(
      createWebSocket,
      { reconnect: { ...fastReconnect, responseTimeoutMs: 50, maxConsecutive: 5 } },
      sttImpl,
    );
    const { done } = collect(stream);
    stream.pushFrame(speechFrame());
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(sockets).toHaveLength(1);
    stream.flush();
    await vi.waitFor(() => expect(sockets[1]?.texts[0]?.['type']).toBe('session.configure'), {
      timeout: 2000,
      interval: 5,
    });
    expect(sockets[0]!.texts.find((t) => t['type'] === 'input.commit')).toEqual({ type: 'input.commit', commit_id: 'c1' });
    // The retired connection's pending read must not take the next frame or the end of input.
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(sockets[1]!.audio.length).toBeGreaterThanOrEqual(1), { timeout: 2000, interval: 5 });
    stream.endInput();
    await done;
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.texts.map((t) => t['type'])).toContain('session.close');
    expect(errors).toHaveLength(0);
  });

  describe('owed commit answers', () => {
    /** A router that answers the listed commit ids (later, as a real socket would) and streams deltas. */
    function commitRouter(answer: string[], onClose?: (ws: FakeSocket) => void) {
      const tickers: ReturnType<typeof setInterval>[] = [];
      const factory = scriptedFactory((ws, attempt) => {
        const send = ws.send;
        ws.send = (data) => {
          send(data);
          if (typeof data !== 'string') return;
          const frame = JSON.parse(data) as { type?: string; commit_id?: string };
          if (frame.type === 'session.configure') {
            setTimeout(() => ws.deliver({ type: 'session.ready', commit_ids: true }), 0);
            if (attempt === 1) tickers.push(setInterval(() => ws.deliver({ type: 'transcript.delta', text: '...' }), 10));
          }
          if (attempt === 1 && frame.type === 'input.commit' && answer.includes(frame.commit_id!)) {
            setTimeout(() => ws.deliver({ type: 'transcript.final', text: '', commit_id: frame.commit_id }), 5);
          }
          if (frame.type === 'session.close') onClose?.(ws);
        };
        ws.open();
      });
      return { ...factory, stop: () => tickers.forEach(clearInterval) };
    }

    it('times out the oldest unanswered commit while a later one is answered and deltas keep coming', async () => {
      process.env.SPEKO_STT_FLUSH_ENDPOINT = 'true';
      const { sockets, createWebSocket, stop } = commitRouter(['c2']);
      const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, responseTimeoutMs: 80, maxConsecutive: 5 } });
      stream.pushFrame(speechFrame());
      await vi.waitFor(() => expect(sockets[0]?.texts.length).toBeGreaterThanOrEqual(1), { timeout: 2000, interval: 5 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      stream.flush();
      stream.pushFrame(speechFrame());
      stream.flush();
      const t0 = Date.now();
      // Deltas are still flowing when the deadline fires.
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 400, interval: 5 });
      expect(Date.now() - t0).toBeLessThan(400);
      stop();
      stream.close();
    });

    it('keeps the connection when every commit is answered', async () => {
      process.env.SPEKO_STT_FLUSH_ENDPOINT = 'true';
      const { sockets, createWebSocket, stop } = commitRouter(['c1', 'c2']);
      const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, responseTimeoutMs: 80, maxConsecutive: 5 } });
      stream.pushFrame(speechFrame());
      await vi.waitFor(() => expect(sockets[0]?.texts.length).toBeGreaterThanOrEqual(1), { timeout: 2000, interval: 5 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      stream.flush();
      stream.pushFrame(speechFrame());
      stream.flush();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(sockets).toHaveLength(1);
      stop();
      stream.close();
    });

    it('reports a session closed with a commit unanswered, and accepts one closed after its empty answer', async () => {
      process.env.SPEKO_STT_FLUSH_ENDPOINT = 'true';
      for (const answered of [false, true]) {
        const { sockets, createWebSocket, stop } = commitRouter(answered ? ['c1'] : [], (ws) =>
          setTimeout(() => ws.deliver({ type: 'session.closed' }), 20),
        );
        const sttImpl = makeStt();
        const errors: { error: Error }[] = [];
        sttImpl.on('error', (e) => errors.push(e));
        const stream = makeStream(createWebSocket, {}, sttImpl);
        const { done } = collect(stream);
        stream.pushFrame(speechFrame());
        await vi.waitFor(() => expect(sockets[0]?.texts.length).toBeGreaterThanOrEqual(1), { timeout: 2000, interval: 5 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        stream.flush();
        stream.endInput();
        await done;
        stop();
        expect(sockets).toHaveLength(1);
        if (answered) {
          expect(errors).toHaveLength(0);
        } else {
          expect(errors).toHaveLength(1);
          expect(errors[0]!.error.message).toMatch(/input.commit unanswered/);
        }
      }
    });
  });

  it('fails a connection whose session.ready never comes, and reconnects', async () => {
    const { sockets, createWebSocket } = scriptedFactory((ws, attempt) => {
      if (attempt > 1) readyOnConfigure(ws, (s) => s.deliver({ type: 'transcript.final', text: 'ok' }));
      ws.open();
    });
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, openTimeoutMs: 50, maxConsecutive: 5 } });
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(finals(got)).toHaveLength(1), { timeout: 2000, interval: 5 });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    stream.close();
    await done;
  });

  it('settles at once when closed while waiting for session.ready', async () => {
    const { createWebSocket } = scriptedFactory((ws) => ws.open());
    const stream = makeStream(createWebSocket, { reconnect: { ...fastReconnect, openTimeoutMs: 60_000 } });
    const { done } = collect(stream);
    stream.pushFrame(speechFrame());
    await new Promise((resolve) => setTimeout(resolve, 20));
    stream.close();
    await done;
  });

  it('uses production defaults (5 consecutive reconnects, 5 s ceiling)', () => {
    expect(DEFAULT_RECONNECT_POLICY.maxConsecutive).toBe(5);
    expect(DEFAULT_RECONNECT_POLICY.maxDelayMs).toBe(5000);
  });

  it('logs one close summary with its counters', async () => {
    const { createWebSocket } = scriptedFactory((ws) => {
      readyOnConfigure(ws, (s) => {
        s.deliver({ type: 'transcript.delta', text: '' });
        s.deliver({ type: 'transcript.final', text: '' });
        s.deliver({ type: 'transcript.final', text: 'hi' });
      });
      ws.open();
    });
    const stream = makeStream(createWebSocket, { sessionId: 'sess-observe' });
    const { got, done } = collect(stream);
    stream.pushFrame(speechFrame());
    await vi.waitFor(() => expect(finals(got)).toHaveLength(1), { timeout: 2000, interval: 5 });
    stream.close();
    await done;

    const find = () =>
      infoSpy.mock.calls.find(
        ([line]: unknown[]) =>
          typeof line === 'string' &&
          line.includes('"marker":"stt_stream_summary"') &&
          line.includes('"sessionId":"sess-observe"'),
      );
    await vi.waitFor(() => expect(find()).toBeDefined(), { timeout: 1000, interval: 5 });
    expect(JSON.parse(find()![0] as string)).toMatchObject({
      sessionId: 'sess-observe',
      framesReceived: 3,
      finalsReceived: 2,
      emptyFinalsDropped: 1,
      transcriptsEmitted: 1,
      audioMsPumped: 100,
    });
  });
});

it('passes through word times and attributed batch transcript labels', async () => {
  const { speko } = makeFakeSpeko(transcribeResult({
    text: 'salut',
    segments: [{ text: 'salut', start_ms: 100, end_ms: 350, speaker: 'S1', language: 'fr' }],
    words: [{ text: 'salut', start_ms: 110, end_ms: 330, speaker: 'S1' }],
  }));
  const event = await recognize(new SpekoSTT({ speko, language: 'en' }), makeFrame());
  expect(event.alternatives?.[0]).toMatchObject({
    speakerId: 'S1', language: 'fr', sourceLanguages: ['fr'],
    words: [{ text: 'salut', startTime: 0.11, endTime: 0.33, speakerId: 'S1' }],
  });
});

it('does not infer a batch speaker when another segment is unattributed', async () => {
  const segments = [
    { text: 'hi', start_ms: 100, end_ms: 300, speaker: 'S1' },
    { text: 'there', start_ms: 301, end_ms: 400 },
  ];
  const { speko } = makeFakeSpeko(transcribeResult({ text: 'hi there', segments }));
  const event = await recognize(new SpekoSTT({ speko, language: 'en' }), makeFrame());
  expect(event.alternatives?.[0]?.speakerId).toBeUndefined();
  expect(event.alternatives?.[0]?.metadata).toEqual({ speko: { segments } });
});

it('refuses known unsafe or unsupported stream option combinations before connecting', () => {
  const { speko } = makeFakeSpeko(transcribeResult({ text: 'hi' }));
  const config = { speko, language: 'en', streaming: true, routerUrl: 'https://router.test', apiKey: 'sk_speko_test' };
  expect(() => new SpekoSTT({ ...config, languageIdentification: true })).toThrow(/explicit Soniox/);
  expect(() => new SpekoSTT({ ...config, diarization: true, routing: { mode: 'explicit', provider: 'deepgram', model: 'nova-3' } })).toThrow(/priced route/);
});
