import {
  type APIConnectOptions,
  APIConnectionError,
  APIError,
  AudioByteStream,
  log,
  tts,
} from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import type { ProviderOptions, Routing } from '@spekoai/sdk';

import { isAbortError, toFrameworkApiError } from './errors.js';
import { routingWire, validateLanguage } from './routing.js';
import {
  defaultCreateWebSocket,
  PERMANENT_WS_CLOSE_CODES,
  routerWsUrl,
  unrefTimer,
  type WebSocketFactory,
  WS_OPEN,
} from './socket.js';
import { USER_AGENT } from './version.js';

/** Default output sample rate. The router returns audio at exactly the rate asked for. */
const DEFAULT_SAMPLE_RATE = 24_000;
const NUM_CHANNELS = 1;
/** A socket that never opens would never fire open, close or error. */
const OPEN_TIMEOUT_MS = 10_000;

export interface SpekoTTSOptions {
  /** The Speko router host (`SPEKO_ROUTER_URL`). */
  routerUrl: string;
  /** Speko API key (`sk_speko_...`). */
  apiKey: string;
  /** BCP-47 language of the agent's speech. The router picks a voice for it in auto mode. */
  language: string;
  /** The router's routing for every synthesis. Omitted, the router picks. */
  routing?: Routing;
  /** Voice id. Optional in auto mode: the router picks a default voice. */
  voice?: string;
  /**
   * The vendor's own settings by provider, sent as `options.provider_options`,
   * e.g. `{ cartesia: { speed: 1.1 } }` or `{ elevenlabs: { stability: 0.5 } }`.
   */
  providerOptions?: ProviderOptions;
  /**
   * Output sample rate advertised to the LiveKit agent and asked of the
   * router, 8000 to 192000. Defaults to 24000.
   */
  sampleRate?: number;
  /** Optional Speko voice session id, used only to tag log lines. */
  sessionId?: string;
  /**
   * Test seam: the socket factory. Production leaves this unset (global
   * WHATWG WebSocket).
   * @internal
   */
  createWebSocket?: WebSocketFactory;
}

/**
 * LiveKit Agents TTS adapter on the Speko router's streaming synthesis
 * (`GET /v1/tts/stream`). Each sentence is one router session:
 * `session.configure`, then the text as one committed utterance after
 * `session.ready`. The 16-bit mono PCM at {@link SpekoTTSOptions.sampleRate}
 * is queued in 20 ms frames as it arrives, so playback starts before the
 * sentence is fully synthesized.
 *
 * Wrap with `tts.StreamAdapter` + a sentence tokenizer to plug into a
 * `voice.AgentSession`, or use `createSpekoComponents()`, which does that.
 */
export class SpekoTTS extends tts.TTS {
  label = 'speko.TTS';
  readonly #options: SpekoTTSOptions;
  readonly #sampleRate: number;

  constructor(options: SpekoTTSOptions) {
    validateLanguage(options.language);
    if (!options.routerUrl) throw new Error('SpekoTTS: routerUrl is required (the Speko router host)');
    if (!options.apiKey) throw new Error('SpekoTTS: apiKey is required');
    const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192_000) {
      throw new Error('SpekoTTS: sampleRate must be a whole number from 8000 to 192000');
    }
    super(sampleRate, NUM_CHANNELS, { streaming: false });
    this.#options = options;
    this.#sampleRate = sampleRate;
  }

  override get provider(): string {
    return 'speko';
  }

  override get model(): string {
    return 'speko-router';
  }

  override synthesize(
    text: string,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ): tts.ChunkedStream {
    return new SpekoTTSChunkedStream({
      text,
      tts: this,
      options: this.#options,
      sampleRate: this.#sampleRate,
      connOptions,
      abortSignal,
    });
  }

  override stream(_options?: { connOptions?: APIConnectOptions }): tts.SynthesizeStream {
    throw new Error(
      'SpekoTTS does not support native text-input streaming; it synthesizes one sentence session at a time. ' +
        'Wrap this instance with `new tts.StreamAdapter(spekoTts, sentenceTokenizer)` ' +
        'from @livekit/agents, or pass it through `createSpekoComponents()` which ' +
        'returns a ready-to-use StreamAdapter-wrapped TTS.',
    );
  }
}

interface SpekoTTSChunkedStreamArgs {
  text: string;
  tts: SpekoTTS;
  options: SpekoTTSOptions;
  sampleRate: number;
  connOptions?: APIConnectOptions;
  abortSignal?: AbortSignal;
}

/** The router's error body on a terminal `error` frame. */
interface RouterErrorBody {
  code?: string;
  message?: string;
  retryable?: boolean;
}

export class SpekoTTSChunkedStream extends tts.ChunkedStream {
  label = 'speko.TTSChunkedStream';
  readonly #options: SpekoTTSOptions;
  readonly #sampleRate: number;

  constructor(args: SpekoTTSChunkedStreamArgs) {
    super(args.text, args.tts, args.connOptions, args.abortSignal);
    this.#options = args.options;
    this.#sampleRate = args.sampleRate;
  }

  protected async run(): Promise<void> {
    const progress = { audioQueued: false };
    try {
      await this.#synthesize(progress);
    } catch (err) {
      // A barge-in aborts the in-flight synthesis: a normal user action, not a
      // provider fault, so return instead of surfacing an error.
      if (this.abortSignal?.aborted || isAbortError(err)) {
        log().info('[SpekoTTS] synthesize:aborted (barge-in)');
        return;
      }
      const error = toFrameworkApiError(err);
      // A retry synthesizes the sentence from its start: once some of it has
      // played, retrying would say it twice.
      if (progress.audioQueued && error.retryable) {
        throw new APIError(`${error.message} (after audio started; not retried)`, { retryable: false });
      }
      throw error;
    }
  }

  async #synthesize(progress: { audioQueued: boolean }): Promise<void> {
    const logger = log();
    const requestId = globalThis.crypto.randomUUID();
    const t0 = Date.now();
    const { routerUrl, apiKey, language, routing, voice, providerOptions, sessionId } = this.#options;
    const sampleRate = this.#sampleRate;
    logger.info(
      { requestId, sessionId, textLength: this.inputText.length, voice, language, sampleRate },
      '[SpekoTTS] synthesize:start',
    );

    const createWebSocket = this.#options.createWebSocket ?? defaultCreateWebSocket;
    const ws = createWebSocket(routerWsUrl(routerUrl, '/v1/tts/stream'), {
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': USER_AGENT,
      // Required on the upgrade; one session per sentence, so one key each.
      'Idempotency-Key': requestId,
    });
    ws.binaryType = 'arraybuffer';

    // 20 ms frames; one is held back so the last can be marked `final`.
    const bstream = new AudioByteStream(sampleRate, NUM_CHANNELS, Math.round(sampleRate / 50));
    let held: AudioFrame | undefined;
    let frameCount = 0;
    const queueFrames = (frames: AudioFrame[]) => {
      for (const frame of frames) {
        if (held !== undefined) this.queue.put({ requestId, segmentId: requestId, frame: held, final: false });
        held = frame;
        frameCount += 1;
        progress.audioQueued = true;
      }
    };
    let route: unknown;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const abortSignal = this.abortSignal;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        abortSignal?.removeEventListener('abort', onAbort);
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => {
        try {
          if (ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'input.cancel' }));
        } catch {
          // ignore
        }
        finish(new DOMException('SpekoTTS synthesis aborted', 'AbortError'));
      };
      const openTimer = setTimeout(
        () =>
          finish(
            new APIConnectionError({
              message: `SpekoTTS: the router socket did not open within ${OPEN_TIMEOUT_MS}ms`,
            }),
          ),
        OPEN_TIMEOUT_MS,
      );
      unrefTimer(openTimer);
      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      abortSignal?.addEventListener('abort', onAbort, { once: true });

      ws.onopen = () => {
        clearTimeout(openTimer);
        ws.send(
          JSON.stringify({
            type: 'session.configure',
            audio: { encoding: 'pcm_s16le', sample_rate_hz: sampleRate, channels: NUM_CHANNELS },
            language,
            ...(routing !== undefined && { routing: routingWire(routing) }),
            ...(voice !== undefined && { voice }),
            ...(providerOptions !== undefined && { options: { provider_options: providerOptions } }),
          }),
        );
      };

      ws.onmessage = (evt: MessageEvent) => {
        const data: unknown = evt.data;
        if (typeof data !== 'string') {
          if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) queueFrames(bstream.write(data));
          return;
        }
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(data) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (frame['type']) {
          case 'session.ready': {
            route = frame['route'];
            const audio = frame['audio'] as { encoding?: string; sample_rate_hz?: number; channels?: number } | undefined;
            // A server that reports the format must report the one asked for.
            if (
              audio !== undefined &&
              (audio.encoding !== 'pcm_s16le' || audio.sample_rate_hz !== sampleRate || audio.channels !== NUM_CHANNELS)
            ) {
              finish(
                new APIError(`SpekoTTS: the router would send ${JSON.stringify(audio)}, not the requested format`, {
                  retryable: false,
                }),
              );
              return;
            }
            ws.send(JSON.stringify({ type: 'input.append', text: this.inputText }));
            ws.send(JSON.stringify({ type: 'input.commit' }));
            // The router finishes the utterance, then ends with session.closed.
            ws.send(JSON.stringify({ type: 'session.close' }));
            return;
          }
          case 'session.closed':
            queueFrames(bstream.flush());
            finish();
            return;
          case 'error': {
            const body = (frame['error'] ?? {}) as RouterErrorBody;
            const message = `SpekoTTS: router error ${body.code ?? 'unknown'}: ${body.message ?? 'no message'}`;
            finish(new APIError(message, { retryable: body.retryable ?? true }));
            return;
          }
          default:
            // utterance.started/timings/done and usage.updated: informational.
            return;
        }
      };

      ws.onerror = () => finish(new APIConnectionError({ message: 'SpekoTTS: router socket error' }));

      ws.onclose = (evt: CloseEvent) => {
        if (PERMANENT_WS_CLOSE_CODES.has(evt.code)) {
          finish(new APIError(`SpekoTTS: router socket closed (code ${evt.code})`, { retryable: false }));
          return;
        }
        finish(
          new APIConnectionError({
            message: `SpekoTTS: router socket closed before session.closed (code ${evt.code})`,
          }),
        );
      };
    });

    if (held === undefined) {
      logger.error({ requestId }, '[SpekoTTS] synthesize:empty-frames');
      // Empty audio is a transient provider glitch: retryable, so the framework
      // re-requests (and auto routing can pick another provider).
      throw new APIError('SpekoTTS: the router returned empty audio', { retryable: true });
    }
    this.queue.put({ requestId, segmentId: requestId, frame: held, final: true });

    logger.info(
      { requestId, sessionId, elapsedMs: Date.now() - t0, frameCount, route },
      '[SpekoTTS] synthesize:done',
    );
  }
}
