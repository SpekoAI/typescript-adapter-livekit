import { APITimeoutError, initializeLogger, llm, stt, tts } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { type CompleteParams, type CompleteStreamEvent, type Speko, SpekoApiError, SpekoConfigError } from '@spekoai/sdk';
import { describe, expect, it, vi } from 'vitest';

import { createSpekoComponents } from './components.js';
import { SpekoLLM } from './llm.js';
import { SpekoSTT } from './stt.js';

initializeLogger({ pretty: false, level: 'silent' });

function makeFakeSpeko() {
  const completeCalls: CompleteParams[] = [];
  const speko = {
    transcribe: vi.fn(),
    async *completeStream(params: CompleteParams): AsyncIterableIterator<CompleteStreamEvent> {
      completeCalls.push(params);
      yield { type: 'response.text.delta', output_index: 0, delta: 'ok' };
      yield { type: 'response.completed', stop_reason: 'stop', usage: {} };
    },
  } as unknown as Speko;
  return { speko, completeCalls };
}

function makeFakeVAD() {
  return {
    stream: () => ({}),
    on: vi.fn(),
    emit: vi.fn(),
  } as unknown as Parameters<typeof createSpekoComponents>[0]['vad'];
}

const streamingCreds = { routerUrl: 'https://router.example.test', apiKey: 'sk_speko_test' };

describe('createSpekoComponents', () => {
  it('returns StreamAdapter-wrapped STT and TTS plus a raw LLM in batch mode', () => {
    const components = createSpekoComponents({
      speko: makeFakeSpeko().speko,
      language: 'en',
      vad: makeFakeVAD(),
      sttStreaming: false,
      sttWordTimestamps: true,
      ...streamingCreds,
    });

    expect(components.stt).toBeInstanceOf(stt.StreamAdapter);
    expect(components.stt.capabilities.alignedTranscript).toBe('word');
    expect(components.llm).toBeInstanceOf(SpekoLLM);
    expect(components.tts).toBeInstanceOf(tts.StreamAdapter);
  });

  it('returns a streaming SpekoSTT by default (no StreamAdapter wrap)', () => {
    const components = createSpekoComponents({
      speko: makeFakeSpeko().speko,
      language: 'en',
      vad: makeFakeVAD(),
      ...streamingCreds,
    });

    expect(components.stt).toBeInstanceOf(SpekoSTT);
    expect(components.stt.capabilities.streaming).toBe(true);
    expect(components.stt.capabilities.alignedTranscript).toBe(false);
    expect(components.tts).toBeInstanceOf(tts.StreamAdapter);
  });

  it('throws without routerUrl or apiKey, batch STT included: the TTS needs them too', () => {
    const base = { speko: makeFakeSpeko().speko, language: 'en', vad: makeFakeVAD() };
    const missing = (o: object) => o as Parameters<typeof createSpekoComponents>[0];
    expect(() => createSpekoComponents(missing(base))).toThrow(/routerUrl and apiKey/);
    expect(() => createSpekoComponents(missing({ ...base, routerUrl: streamingCreds.routerUrl }))).toThrow(
      /routerUrl and apiKey/,
    );
    expect(() => createSpekoComponents(missing({ ...base, apiKey: streamingCreds.apiKey }))).toThrow(
      /routerUrl and apiKey/,
    );
    expect(() => createSpekoComponents(missing({ ...base, sttStreaming: false }))).toThrow(/routerUrl and apiKey/);
  });

  it('requires a language', () => {
    expect(() =>
      createSpekoComponents({ speko: makeFakeSpeko().speko, language: '', vad: makeFakeVAD(), ...streamingCreds }),
    ).toThrow(/language is required/);
  });

  it('accepts STT keywords in batch and streaming mode', () => {
    const base = {
      speko: makeFakeSpeko().speko,
      language: 'en',
      vad: makeFakeVAD(),
      sttKeywords: ['Speko'],
      ...streamingCreds,
    };
    expect(() => createSpekoComponents({ ...base, sttStreaming: false })).not.toThrow();
    expect(() => createSpekoComponents(base)).not.toThrow();
    expect(() => createSpekoComponents({ ...base, sttKeywords: [], sttStreaming: false })).not.toThrow();
  });

  it('sends each stage its own routing, and the LLM tuning and tools', async () => {
    const { speko, completeCalls } = makeFakeSpeko();
    const components = createSpekoComponents({
      speko,
      language: 'en',
      vad: makeFakeVAD(),
      ...streamingCreds,
      routing: {
        llm: { mode: 'auto', objective: 'latency', deny_providers: ['groq'] },
        tts: { mode: 'explicit', provider: 'cartesia', model: 'sonic-3' },
      },
      llm: { temperature: 0.2, maxTokens: 300 },
      tools: [{ name: 'lookup' }],
      voice: 'v1',
      ttsOptions: { sampleRate: 16_000, providerOptions: { cartesia: { speed: 1.1 } } },
    });

    const ctx = llm.ChatContext.empty();
    ctx.addMessage({ role: 'user', content: 'hi' });
    await components.llm.chat({ chatCtx: ctx }).collect();
    expect(completeCalls[0]).toMatchObject({
      routing: { mode: 'auto', objective: 'latency', deny_providers: ['groq'] },
      temperature: 0.2,
      max_output_tokens: 300,
      tools: [{ name: 'lookup' }],
    });

    const sent: Record<string, unknown>[] = [];
    class StubSocket {
      readyState = 0;
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      constructor() {
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 0);
      }
      send(data: string) {
        const frame = JSON.parse(data) as Record<string, unknown>;
        sent.push(frame);
        if (frame['type'] === 'session.configure') {
          this.onmessage?.({ data: JSON.stringify({ type: 'session.ready', request_id: 'r', route: {} }) });
        }
        if (frame['type'] === 'input.commit') {
          this.onmessage?.({ data: new ArrayBuffer(640) });
          this.onmessage?.({ data: JSON.stringify({ type: 'utterance.done', sequence: 1 }) });
        }
        if (frame['type'] === 'session.close') {
          this.onmessage?.({ data: JSON.stringify({ type: 'session.closed', usage: {} }) });
        }
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', StubSocket);
    try {
      for await (const _ of components.tts.synthesize('hi')) void _;
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent[0]).toMatchObject({
      type: 'session.configure',
      routing: { mode: 'explicit', provider: 'cartesia', model: 'sonic-3' },
      voice: 'v1',
      audio: { encoding: 'pcm_s16le', sample_rate_hz: 16_000, channels: 1 },
      options: { provider_options: { cartesia: { speed: 1.1 } } },
    });
  });

  describe('batch STT failures through the returned component', () => {
    const frame = () => new AudioFrame(new Int16Array(1600), 16_000, 1, 1600);
    function batch(error: Error) {
      const { speko } = makeFakeSpeko();
      const transcribe = speko.transcribe as unknown as ReturnType<typeof vi.fn>;
      transcribe.mockRejectedValue(error);
      const components = createSpekoComponents({
        speko,
        language: 'en',
        vad: makeFakeVAD(),
        sttStreaming: false,
        ...streamingCreds,
      });
      return { stt: components.stt, transcribe };
    }

    it('rejects with the classified timeout when nobody listens for errors', async () => {
      const { stt: batchStt, transcribe } = batch(new DOMException('This operation was aborted', 'AbortError'));
      await expect(batchStt.recognize(frame())).rejects.toBeInstanceOf(APITimeoutError);
      expect(transcribe).toHaveBeenCalledTimes(1);
    });

    it('reports a timeout as recoverable, and a router refusal or local misconfiguration as unrecoverable', async () => {
      for (const [error, recoverable] of [
        [new DOMException('This operation was aborted', 'AbortError'), true],
        [new SpekoApiError('no credit', 402, 'insufficient_credit', { retryable: false }), false],
        [new SpekoConfigError('Speko: no router host'), false],
      ] as const) {
        const { stt: batchStt, transcribe } = batch(error);
        const events: { recoverable: boolean }[] = [];
        batchStt.on('error', (e) => events.push(e));
        await expect(batchStt.recognize(frame())).rejects.toThrow();
        expect(transcribe).toHaveBeenCalledTimes(1);
        expect(events).toHaveLength(1);
        expect(events[0]!.recoverable).toBe(recoverable);
      }
    });
  });
});
