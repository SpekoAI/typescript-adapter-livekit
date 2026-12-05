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

import { toFrameworkApiError } from './errors.js';
import { routingWire, validateLanguage, validateRouting } from './routing.js';
import {
  defaultCreateWebSocket,
  PERMANENT_WS_CLOSE_CODES,
  routerWsUrl,
  unrefTimer,
  validateRouterTarget,
  type WebSocketFactory,
  WS_OPEN,
} from './socket.js';
import { USER_AGENT } from './version.js';

/** Default output sample rate. The router returns audio at exactly the rate asked for. */
const DEFAULT_SAMPLE_RATE = 24_000;
const NUM_CHANNELS = 1;
/** A socket that never opens would never fire open, close or error. */
const OPEN_TIMEOUT_MS = 10_000;
/** From open to `session.ready`. */
const READY_TIMEOUT_MS = 10_000;
/** Longest silence from the router while a sentence is being synthesized. */
const IDLE_TIMEOUT_MS = 15_000;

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
 * Each supported option read exactly once into a frozen plain object, so the
 * values that are validated are the values that are sent, whatever the
 * caller's object is (accessors, a class instance, later mutation).
 */
function snapshotOptions(options: SpekoTTSOptions): Readonly<SpekoTTSOptions> {
  const { routerUrl, apiKey, language, routing, voice, providerOptions, sampleRate, sessionId, createWebSocket } =
    options;
  return Object.freeze({
    routerUrl,
    apiKey,
    language,
    ...(routing !== undefined && { routing }),
    ...(voice !== undefined && { voice }),
    ...(providerOptions !== undefined && { providerOptions }),
    ...(sampleRate !== undefined && { sampleRate }),
    ...(sessionId !== undefined && { sessionId }),
    ...(createWebSocket !== undefined && { createWebSocket }),
  });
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

  constructor(input: SpekoTTSOptions) {
    const options = snapshotOptions(input);
    validateLanguage(options.language);
    validateRouterTarget(options.routerUrl, options.apiKey, 'SpekoTTS');
    validateRouting(options.routing, 'SpekoTTS');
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
  /**
   * The sentence's Idempotency-Key, the same on every framework retry: once
   * the router has admitted the sentence, a retry is refused instead of
   * synthesized (and billed) a second time.
   */
  readonly #requestKey = globalThis.crypto.randomUUID();

  constructor(args: SpekoTTSChunkedStreamArgs) {
    // Exported, so it can be built without SpekoTTS: check and copy the exact
    // host and key this stream will send the upgrade to, before its task starts.
    const options = snapshotOptions(args.options);
    validateRouterTarget(options.routerUrl, options.apiKey, 'SpekoTTSChunkedStream');
    super(args.text, args.tts, args.connOptions, args.abortSignal);
    this.#options = options;
    this.#sampleRate = args.sampleRate;
  }

  protected async run(): Promise<void> {
    const logger = log();
    const requestId = this.#requestKey;
    const t0 = Date.now();
    const { language, voice, sessionId } = this.#options;
    logger.info(
      { requestId, sessionId, textLength: this.inputText.length, voice, language, sampleRate: this.#sampleRate },
      '[SpekoTTS] synthesize:start',
    );
    // One frame is held back so the last can be marked `final`.
    let held: AudioFrame | undefined;
    let frameCount = 0;
    try {
      const { route } = await streamSentence({
        options: this.#options,
        sampleRate: this.#sampleRate,
        text: this.inputText,
        requestId,
        signal: this.abortSignal,
        onFrames: (frames) => {
          for (const frame of frames) {
            if (held !== undefined) this.queue.put({ requestId, segmentId: requestId, frame: held, final: false });
            held = frame;
            frameCount += 1;
          }
        },
      });
      if (held !== undefined) this.queue.put({ requestId, segmentId: requestId, frame: held, final: true });
      logger.info({ requestId, sessionId, elapsedMs: Date.now() - t0, frameCount, route }, '[SpekoTTS] synthesize:done');
    } catch (err) {
      // A barge-in aborts the in-flight synthesis: a normal user action, not a
      // provider fault, so return instead of surfacing an error.
      // Only the framework's signal means barge-in; any other abort is a fault.
      if (this.abortSignal?.aborted) {
        logger.info('[SpekoTTS] synthesize:aborted (barge-in)');
        return;
      }
      logger.error(
        { requestId, elapsedMs: Date.now() - t0, frameCount, error: err instanceof Error ? err.message : String(err) },
        '[SpekoTTS] synthesize:error',
      );
      throw ttsFailure(err, frameCount > 0);
    }
  }
}

/**
 * The framework error for a failed synthesis. A retry synthesizes the
 * sentence from its start, so once some of it was queued for playback the
 * failure is not retryable: retrying would say it twice.
 * @internal
 */
export function ttsFailure(err: unknown, audioQueued: boolean): APIError {
  const error = toFrameworkApiError(err);
  if (audioQueued && error.retryable) {
    return new APIError(`${error.message} (after audio started; not retried)`, { retryable: false });
  }
  return error;
}

interface StreamSentenceArgs {
  options: SpekoTTSOptions;
  sampleRate: number;
  text: string;
  /** Sent as the upgrade's Idempotency-Key. */
  requestId: string;
  signal?: AbortSignal;
  /** Receives 20 ms PCM frames as the router streams them. */
  onFrames: (frames: AudioFrame[]) => void;
}

/**
 * One router `/v1/tts/stream` session for one sentence: `session.configure`,
 * then the text as one committed utterance after `session.ready`, and
 * `session.close` once its `utterance.done` arrives. Resolves on
 * `session.closed` with the route; rejects with an `APIError` (the router's
 * `retryable` verdict on an error frame, or a deadline for ready or for the
 * next frame), or an AbortError when `signal` aborts (after `input.cancel`).
 * @internal
 */
export async function streamSentence(args: StreamSentenceArgs): Promise<{ route: unknown }> {
  const { options, sampleRate, text, requestId, signal, onFrames } = args;
  const { routerUrl, apiKey, language, routing, voice, providerOptions } = options;
  const createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
  const ws = createWebSocket(routerWsUrl(routerUrl, '/v1/tts/stream'), {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': USER_AGENT,
    // Required on the upgrade; one session per sentence, so one key each.
    'Idempotency-Key': requestId,
  });
  ws.binaryType = 'arraybuffer';

  const bstream = new AudioByteStream(sampleRate, NUM_CHANNELS, Math.round(sampleRate / 50));
  let frameCount = 0;
  const emit = (frames: AudioFrame[]) => {
    if (frames.length === 0) return;
    frameCount += frames.length;
    onFrames(frames);
  };
  let route: unknown;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    let utteranceDone = false;
    /** (Re)arm the deadline for the router's next frame. */
    const expectWithin = (ms: number, what: string) => {
      if (settled) return;
      clearTimeout(phaseTimer);
      phaseTimer = setTimeout(
        () => finish(new APIConnectionError({ message: `SpekoTTS: no ${what} from the router within ${ms}ms` })),
        ms,
      );
      unrefTimer(phaseTimer);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(openTimer);
      clearTimeout(phaseTimer);
      signal?.removeEventListener('abort', onAbort);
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
          new APIConnectionError({ message: `SpekoTTS: the router socket did not open within ${OPEN_TIMEOUT_MS}ms` }),
        ),
      OPEN_TIMEOUT_MS,
    );
    unrefTimer(openTimer);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    ws.onopen = () => {
      clearTimeout(openTimer);
      expectWithin(READY_TIMEOUT_MS, 'session.ready');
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
        expectWithin(IDLE_TIMEOUT_MS, 'audio');
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) emit(bstream.write(data));
        return;
      }
      if (route !== undefined) expectWithin(IDLE_TIMEOUT_MS, 'frame');
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      switch (frame['type']) {
        case 'session.ready': {
          route = frame['route'] ?? null;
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
          ws.send(JSON.stringify({ type: 'input.append', text }));
          ws.send(JSON.stringify({ type: 'input.commit' }));
          // session.close waits for utterance.done: once closed, the router
          // reads no more controls, so a barge-in could not cancel.
          expectWithin(IDLE_TIMEOUT_MS, 'audio');
          return;
        }
        case 'utterance.done':
          utteranceDone = true;
          ws.send(JSON.stringify({ type: 'session.close' }));
          return;
        case 'session.closed':
          if (!utteranceDone) {
            // A close without the utterance's done event can follow a cut
            // provider stream: the audio so far is not the whole sentence.
            finish(new APIConnectionError({ message: 'SpekoTTS: the router closed the session before utterance.done' }));
            return;
          }
          emit(bstream.flush());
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
        new APIConnectionError({ message: `SpekoTTS: router socket closed before session.closed (code ${evt.code})` }),
      );
    };
  });

  if (frameCount === 0) {
    // The session closed cleanly, so the router billed it: a retry would be
    // refused under the same key anyway.
    throw new APIError('SpekoTTS: the router returned empty audio', { retryable: false });
  }
  return { route };
}
