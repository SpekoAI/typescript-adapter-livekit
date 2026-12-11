import type { AudioBuffer } from '@livekit/agents';
import { type APIConnectOptions, asLanguageCode, type LanguageCode, stt, voice } from '@livekit/agents';
import type { AudioFrame } from '@livekit/rtc-node';
import type { BatchTranscriptionOptions, Routing, Speko } from '@spekoai/sdk';

import { framesToWav } from './audio.js';
import { sdkFailure } from './errors.js';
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

export interface SpekoSTTOptions {
  /** Initialised Speko client from `@spekoai/sdk` (batch mode calls `speko.transcribe`). */
  speko: Speko;
  /** BCP-47 language of the caller's speech, e.g. `en` or `es-MX`. */
  language: string;
  /** The router's routing for every transcription. Omitted, the router picks. */
  routing?: Routing;
  /** Optional Speko voice session id, used only to tag this STT's log lines. */
  sessionId?: string;
  /**
   * Vocabulary-biasing terms, at most 100 of at most 64 characters. A routed
   * model that cannot honour them refuses the request.
   */
  keywords?: readonly string[];
  /** Ask for speaker labels on routes that support them. */
  diarization?: boolean;
  /** Ask the streaming router for spoken-language labels on supporting routes. */
  languageIdentification?: boolean;
  /** Request word-level timing on eligible native batch models only. */
  wordTimestamps?: boolean;
  /**
   * Stream microphone audio over the router's `GET /v1/stt/stream` WebSocket.
   * When `true`, this STT declares `{ streaming: true }` and `stream()` holds
   * one socket per call, emitting interim and final transcripts. When `false`
   * (default for direct construction), each VAD-bounded utterance is uploaded
   * as one WAV through `speko.transcribe`; wrap it with `stt.StreamAdapter`.
   *
   * Streaming needs {@link routerUrl} and {@link apiKey}: the SDK client does
   * not expose them.
   */
  streaming?: boolean;
  /** The Speko router host, e.g. the value of `SPEKO_ROUTER_URL`. Required when streaming. */
  routerUrl?: string;
  /** Speko API key (`sk_speko_...`). Required when streaming. */
  apiKey?: string;
  /**
   * Test seam: WebSocket factory forwarded to every stream created by
   * {@link SpekoSTT.stream}. Production leaves this unset (global WHATWG
   * WebSocket).
   * @internal
   */
  createWebSocket?: WebSocketFactory;
  /**
   * Test seam: reconnect policy overrides forwarded to every stream created by
   * {@link SpekoSTT.stream}.
   * @internal
   */
  reconnect?: Partial<ReconnectPolicy>;
}

/**
 * LiveKit Agents STT adapter on the Speko router.
 *
 *   - Batch (default): uploads one VAD-bounded WAV per recognition call to
 *     `POST /v1/stt/transcriptions` through `speko.transcribe`. Declares
 *     `{ streaming: false }`; wrap with `stt.StreamAdapter` + a VAD.
 *
 *   - Streaming (`{ streaming: true }`): one `GET /v1/stt/stream` WebSocket per
 *     call: `session.configure`, then raw PCM after `session.ready`, with
 *     `transcript.delta` and `transcript.final` frames back. Declares
 *     `{ streaming: true, interimResults: true }`.
 */
export type { WebSocketFactory };

export class SpekoSTT extends stt.STT {
  label = 'speko.STT';
  readonly #speko: Speko;
  readonly #language: string;
  readonly #routing: Routing | undefined;
  readonly #sessionId: string | undefined;
  readonly #keywords: readonly string[] | undefined;
  readonly #streaming: boolean;
  readonly #diarization: boolean;
  readonly #languageIdentification: boolean;
  readonly #batchOptions: BatchTranscriptionOptions | undefined;
  readonly #routerUrl: string | undefined;
  readonly #apiKey: string | undefined;
  readonly #createWebSocket: WebSocketFactory | undefined;
  readonly #reconnect: Partial<ReconnectPolicy> | undefined;
  /**
   * Live streams handed out by {@link stream}. Session-scoped (one stream per
   * call in practice); pruned lazily in {@link flushActiveStreams}.
   */
  readonly #activeStreams = new Set<SpekoSpeechStream>();

  constructor(options: SpekoSTTOptions) {
    const { streaming = false, diarization, languageIdentification, keywords, routing } = options;
    const selectedRouting = snapshotRouting(routing);
    super({ streaming, interimResults: streaming, alignedTranscript: !streaming && options.wordTimestamps === true ? 'word' : false });
    validateLanguage(options.language);
    if (!streaming && languageIdentification) {
      throw new Error('SpekoSTT: spoken language identification needs streaming mode.');
    }
    if (streaming && options.wordTimestamps) {
      throw new Error('SpekoSTT: word timings need batch mode.');
    }
    validateRouting(selectedRouting, 'SpekoSTT');
    if (streaming) {
      if (!options.routerUrl || !options.apiKey) {
        throw new Error(
          'SpekoSTT: streaming mode requires `routerUrl` and `apiKey` (the SDK client does not expose them). ' +
            'Pass the same router host and API key you gave the Speko client.',
        );
      }
      validateRouterTarget(options.routerUrl, options.apiKey, 'SpekoSTT');
    }
    this.#speko = options.speko;
    this.#language = options.language;
    this.#sessionId = options.sessionId;
    this.#keywords = keywords?.length ? [...keywords] : undefined;
    this.#streaming = streaming;
    this.#diarization = diarization === true;
    this.#languageIdentification = languageIdentification === true;
    this.#routing = streaming
      ? streamingRouting(selectedRouting, this.#diarization || Boolean(this.#keywords), this.#languageIdentification)
      : selectedRouting;
    const batchOptions = {
      ...(this.#keywords && { keywords: [...this.#keywords] }),
      ...(this.#diarization && { diarization: true }),
      ...(options.wordTimestamps && { word_timestamps: true }),
    };
    this.#batchOptions = !streaming && Object.keys(batchOptions).length ? batchOptions : undefined;
    this.#routerUrl = options.routerUrl;
    this.#apiKey = options.apiKey;
    this.#createWebSocket = options.createWebSocket;
    this.#reconnect = options.reconnect;
  }

  override get provider(): string {
    return 'speko';
  }

  override get model(): string {
    return 'speko-router';
  }

  protected async _recognize(
    frame: AudioBuffer,
    abortSignal?: AbortSignal,
  ): Promise<stt.SpeechEvent> {
    const wav = framesToWav(frame);
    let result;
    try {
      result = await this.#speko.transcribe(wav, {
        language: this.#language,
        ...(this.#batchOptions && { options: this.#batchOptions }),
        ...(this.#routing !== undefined && { routing: this.#routing }),
        ...(abortSignal !== undefined && { signal: abortSignal }),
      });
    } catch (err) {
      // An abort (barge-in) propagates unchanged for the framework to handle.
      // Any other fault becomes a classified APIError so the batch STT retry
      // loop engages (a transient blip retries instead of closing the call).
      // Only the framework's signal means barge-in; an SDK deadline's abort is a fault.
      if (abortSignal?.aborted) throw err;
      const error = sdkFailure(err);
      // LiveKit's batch path (StreamAdapter) logs a thrown recognize error and
      // moves on, so without this event the lost utterance would be invisible.
      // A transient fault is recoverable (the call goes on with the next
      // utterance); a router refusal (key, credit) would fail every utterance.
      // A re-emitting wrapper with no listener of its own makes emit throw:
      // the rejection below must still reach the caller.
      try {
        if (this.listenerCount('error') > 0) {
          this.emit('error', {
            type: 'stt_error',
            timestamp: Date.now(),
            label: this.label,
            error,
            recoverable: error.retryable,
          });
        }
      } catch {
        // ignore
      }
      throw error;
    }

    const segments = result.segments ?? [];
    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      alternatives: [
        {
          text: result.text,
          startTime: segments.length > 0 ? segments[0]!.start_ms / 1000 : 0,
          endTime: segments.length > 0 ? segments[segments.length - 1]!.end_ms / 1000 : 0,
          confidence: providerConfidence((result as { confidence?: unknown }).confidence) ?? 1,
          ...transcriptLabels(segments, asLanguageCode(this.#language), batchSpeaker(segments)),
          ...(result.words?.length ? {
            words: result.words.map((word) => voice.createTimedString({
              text: word.text,
              startTime: word.start_ms / 1000,
              endTime: word.end_ms / 1000,
              speakerId: word.speaker,
            })),
          } : {}),
        },
      ],
    };
  }

  override stream(options?: { connOptions?: APIConnectOptions }): stt.SpeechStream {
    if (!this.#streaming) {
      throw new Error(
        'SpekoSTT (batch mode) does not support native microphone streaming; it uploads one ' +
          'VAD-bounded utterance. Either construct with `{ streaming: true, routerUrl, apiKey }`, ' +
          'wrap this instance with `new stt.StreamAdapter(spekoStt, vad)` from @livekit/agents, ' +
          'or pass it through `createSpekoComponents()`.',
      );
    }
    if (!this.#routerUrl || !this.#apiKey) {
      // Unreachable: the constructor rejects streaming without both.
      throw new Error('SpekoSTT: streaming requires routerUrl and apiKey');
    }
    const stream = new SpekoSpeechStream(this, {
      routerUrl: this.#routerUrl,
      apiKey: this.#apiKey,
      language: this.#language,
      routing: this.#routing,
      sessionId: this.#sessionId,
      keywords: this.#keywords,
      diarization: this.#diarization,
      languageIdentification: this.#languageIdentification,
      ...(this.#createWebSocket ? { createWebSocket: this.#createWebSocket } : {}),
      ...(this.#reconnect ? { reconnect: this.#reconnect } : {}),
      ...(options?.connOptions ? { connOptions: options.connOptions } : {}),
    });
    this.#activeStreams.add(stream);
    return stream;
  }

  /**
   * Push the framework's FLUSH_SENTINEL into every live stream. The worker
   * calls this at VAD end-of-speech: the @livekit/agents voice pipeline never
   * flushes a native streaming STT itself, so without this nudge the provider
   * finalizes on its own silence timer. No-op per stream once it is closed or
   * its input has ended; retired streams are pruned here.
   */
  flushActiveStreams(): void {
    for (const stream of this.#activeStreams) {
      if (stream.isRetired) {
        this.#activeStreams.delete(stream);
        continue;
      }
      try {
        stream.flush();
      } catch {
        this.#activeStreams.delete(stream);
      }
    }
  }
}

// --- streaming WebSocket SpeechStream --------------------------------------

interface SpekoSpeechStreamOptions {
  readonly routerUrl: string;
  readonly apiKey: string;
  readonly language: string;
  readonly routing: Routing | undefined;
  /** Session id for log tagging only. */
  readonly sessionId?: string;
  readonly keywords: readonly string[] | undefined;
  readonly diarization?: boolean;
  readonly languageIdentification?: boolean;
  readonly connOptions?: APIConnectOptions;
  /** Reconnect policy override; tests shrink the delays. */
  readonly reconnect?: Partial<ReconnectPolicy>;
  /** WebSocket factory override (defaults to the global WHATWG `WebSocket`). */
  readonly createWebSocket?: WebSocketFactory;
}

/** A time-aligned span on a router transcript frame, in milliseconds. */
interface RouterSegment {
  text: string;
  start_ms?: number;
  end_ms?: number;
  speaker?: string;
  language?: string;
}

function providerConfidence(value: unknown): number | undefined {
  return typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined;
}

function timedRouterWords(value: unknown): ReturnType<typeof voice.createTimedString>[] {
  if (!Array.isArray(value)) return [];
  const words: ReturnType<typeof voice.createTimedString>[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { text, start_ms: start, end_ms: end, confidence, speaker } = item as Record<string, unknown>;
    if (typeof text !== 'string' || !text || typeof start !== 'number' || typeof end !== 'number' ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) continue;
    const score = providerConfidence(confidence);
    words.push(voice.createTimedString({
      text,
      startTime: start / 1000,
      endTime: end / 1000,
      ...(score !== undefined && { confidence: score }),
      ...(typeof speaker === 'string' && { speakerId: speaker }),
    }));
  }
  return words;
}

function snapshotRouting(routing: Routing | undefined): Routing | undefined {
  if (routing === undefined) return undefined;
  const mode = routing.mode;
  if (mode === 'explicit') {
    const { provider, model } = routing;
    if (typeof model !== 'string' || model === '') throw new Error('SpekoSTT: explicit routing needs a model');
    if (provider !== undefined) return { mode, provider, model };
    const separator = model.indexOf('/');
    if (separator <= 0 || separator === model.length - 1) {
      throw new Error('SpekoSTT: an explicit route needs a provider and model.');
    }
    return { mode, model: model as `${string}/${string}` };
  }
  if (mode === 'auto') {
    const { objective, allow_providers, deny_providers } = routing;
    return {
      mode,
      ...(objective !== undefined && { objective }),
      ...(allow_providers !== undefined && { allow_providers: [...allow_providers] }),
      ...(deny_providers !== undefined && { deny_providers: [...deny_providers] }),
    };
  }
  throw new Error(`SpekoSTT: routing.mode must be 'auto' or 'explicit', got ${JSON.stringify(mode)}`);
}

function streamingRouting(routing: Routing | undefined, pricedOptions: boolean, languageIdentification: boolean): Routing | undefined {
  if (routing?.mode === 'explicit') {
    let provider = routing.provider?.trim().toLowerCase() ?? '';
    let model = routing.model.trim();
    const separator = model.indexOf('/');
    const prefix = model.slice(0, separator).trim().toLowerCase();
    const remainder = model.slice(separator + 1).trim();
    // A combined pin claims only the first component as a provider.
    if (separator > 0 && prefix && remainder && (!provider || provider === prefix)) {
      provider ||= prefix;
      model = remainder;
    }
    if (pricedOptions && provider === 'deepgram') throw new Error('SpekoSTT: Deepgram live keywords and diarization require priced route support.');
    if (!languageIdentification || provider === 'soniox' && /^stt-rt-v[56]$/.test(model)) {
      return { mode: 'explicit', provider, model };
    }
  }
  if (languageIdentification) throw new Error('SpekoSTT: spoken language identification requires an explicit Soniox stt-rt-v5 or stt-rt-v6 model.');
  if (!pricedOptions) return routing;
  const auto = routing?.mode === 'auto' ? routing : undefined;
  // A router key alone does not establish BYOK for an unpriced managed option.
  return { ...auto, mode: 'auto', deny_providers: [...new Set([...(auto?.deny_providers ?? []), 'deepgram'])] };
}

function batchSpeaker(segments: RouterSegment[]): string | undefined {
  const speaker = segments[0]?.speaker;
  return speaker && segments.every((segment) => segment.speaker === speaker) ? speaker : undefined;
}

function transcriptLabels(segments: RouterSegment[], hint: LanguageCode, speaker?: unknown): Pick<stt.SpeechData, 'language' | 'speakerId' | 'sourceLanguages' | 'metadata'> {
  const speakerId = typeof speaker === 'string' && speaker ? speaker : undefined;
  const languageDurations = new Map<string, number>();
  for (const segment of segments) {
    if (typeof segment.language !== 'string' || !segment.language) continue;
    const duration = Math.max(0, (segment.end_ms ?? 0) - (segment.start_ms ?? 0));
    languageDurations.set(segment.language, (languageDurations.get(segment.language) ?? 0) + duration);
  }
  const sourceLanguages = [...languageDurations].sort((a, b) => b[1] - a[1]).map(([language]) => asLanguageCode(language));
  return {
    language: sourceLanguages[0] ?? hint,
    ...(speakerId ? { speakerId } : {}),
    ...(sourceLanguages.length ? { sourceLanguages } : {}),
    ...(segments.some((segment) => segment.speaker) ? { metadata: { speko: { segments } } } : {}),
  };
}


/** The router's error body on a terminal `error` frame. */
interface RouterErrorBody {
  code?: string;
  message?: string;
  retryable?: boolean;
}

/**
 * Reconnect resilience policy. A transient socket drop (a network blip, a
 * gateway pod cycling, the now-fixed server-side 4401 auth race) must NEVER
 * permanently deafen a live call, so we reconnect with jittered exponential
 * backoff and a budget that RESETS after any connection that stayed healthy for
 * a while - a long call with occasional drops can't exhaust a fixed count. A
 * truly dead endpoint still gives up after `maxConsecutive` rapid failures (so
 * we don't spin forever), and giving up surfaces a recoverable:false error to
 * the session instead of going silently quiet.
 */
export interface ReconnectPolicy {
  /** Base backoff before exponential growth + jitter. */
  baseDelayMs: number;
  /** Backoff ceiling. */
  maxDelayMs: number;
  /** Consecutive failures (with no healthy connection between them) before giving up. */
  maxConsecutive: number;
  /** A connection open at least this long resets the consecutive-failure budget. */
  healthyMs: number;
  /** If the socket never opens within this, fail it so a half-open socket can't hang run(). */
  openTimeoutMs: number;
  /**
   * Absolute cap on TOTAL reconnects across the whole call, independent of the
   * healthy-stretch reset. The consecutive-failure budget resets after any
   * healthy+audio connection, so a socket that recycles every ~11s would
   * otherwise reconnect FOREVER - deaf for a window each cycle - and never give
   * up. This bounds the lifetime churn: a chronic flap escalates (gives up)
   * instead of silently degrading the call forever.
   */
  maxLifetime: number;
  /**
   * After `input.commit` or `session.close`, the router must keep answering:
   * a socket silent this long while an answer is owed is failed. Plain
   * microphone silence arms no timer.
   */
  responseTimeoutMs: number;
}

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  baseDelayMs: 250,
  maxDelayMs: 5_000,
  maxConsecutive: 5,
  healthyMs: 10_000,
  openTimeoutMs: 10_000,
  maxLifetime: 50,
  responseTimeoutMs: 15_000,
};

/** A reconnect failure the run loop must NOT retry (permanent close code). */
class PermanentStreamError extends Error {
  readonly permanent = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'PermanentStreamError';
  }
}

function isPermanentStreamError(err: unknown): boolean {
  return (
    err instanceof PermanentStreamError ||
    (typeof err === 'object' && err !== null && (err as { permanent?: unknown }).permanent === true)
  );
}

/** The `stt_error` payload shape, derived from the exported callback type. */
type SttErrorEvent = Parameters<stt.STTCallbacks['error']>[0];

/**
 * Jittered exponential backoff for reconnect attempt `attempt` (1-based). Full
 * jitter in [exp/2, exp] where exp = min(base * 2^(attempt-1), max), so many
 * concurrent sessions don't reconnect in lockstep and hammer a recovering
 * gateway. Waiting this out with a REAL timer (see {@link SpekoSpeechStream})
 * also guarantees the reconnect loop yields to the macrotask queue every
 * iteration - it can never starve the worker event loop with a tight microtask
 * spin. `rng` is injectable for deterministic tests.
 */
export function reconnectBackoffMs(
  attempt: number,
  policy: Pick<ReconnectPolicy, 'baseDelayMs' | 'maxDelayMs'> = DEFAULT_RECONNECT_POLICY,
  rng: () => number = Math.random,
): number {
  const exp = Math.min(policy.baseDelayMs * 2 ** Math.max(0, attempt - 1), policy.maxDelayMs);
  const half = exp / 2;
  return Math.round(half + rng() * half);
}

/**
 * Build the `stt_error` event the AgentSession listens for on the STT instance
 * (`stt.on('error', ...)`). Mirrors the framework's private `emitError` shape: we
 * cannot trigger that by throwing from `run()` because `run()` is fire-and-forget
 * via `startSoon` (a throw becomes an unhandled rejection), so emitting this
 * directly is how a permanently-dead stream is surfaced to the session instead
 * of silently going deaf. `recoverable: false` says it is gone for good.
 */
export function buildSttErrorEvent(label: string, error: Error): SttErrorEvent {
  return {
    type: 'stt_error',
    timestamp: Date.now(),
    label,
    error,
    recoverable: false,
  };
}

/**
 * Opt-in commit path (read per-call so tests / runtime env changes take effect
 * without a re-import). When on, an utterance-boundary FLUSH_SENTINEL - pushed
 * by the worker at VAD end-of-speech - is sent to the router as an
 * `input.commit` frame, which the router answers with one `transcript.final`.
 * Default off: the sentinel is swallowed. See SPEKO_STT_FLUSH_ENDPOINT.
 */
export function sttFlushEndpointEnabled(): boolean {
  return process.env.SPEKO_STT_FLUSH_ENDPOINT === 'true';
}

/**
 * Long-lived streaming STT over the router's `/v1/stt/stream` WebSocket.
 * LiveKit calls `stream()` once per session and keeps the returned
 * `SpeechStream` for the whole call, pushing every captured `AudioFrame` into
 * `this.input`. One router session per connection; a dropped connection is
 * reconnected as a new session.
 *
 * Resilience contract: a WS failure must NOT crash the session. On any socket
 * error or unexpected close we log loudly, attempt a bounded reconnect, and if
 * reconnects are exhausted we return cleanly from `run()` after surfacing a
 * recoverable:false `stt_error`.
 */
export class SpekoSpeechStream extends stt.SpeechStream {
  label = 'speko.SpeechStream';
  readonly #sttImpl: SpekoSTT;
  readonly #opts: SpekoSpeechStreamOptions;
  readonly #language: LanguageCode;
  readonly #policy: ReconnectPolicy;
  readonly #createWebSocket: WebSocketFactory;
  #speaking = false;
  /** The input audio format, read from the first frame; `session.configure` declares it. */
  #format: { sampleRate: number; channels: number } | undefined;
  /** A frame read to learn the format but not yet sent (its connection dropped first). */
  #pendingFrame: AudioFrame | undefined;
  #inflight: Promise<IteratorResult<AudioFrame | typeof stt.SpeechStream.FLUSH_SENTINEL>> | undefined;
  #framesReceived = 0;
  #finalsReceived = 0;
  #emptyFinalsDropped = 0;
  #transcriptsEmitted = 0;
  #audioMsPumped = 0;
  #summaryLogged = false;
  /** Fails the open connection; set while one is open, so close() settles it. */
  #stopConnection: (() => void) | undefined;

  /**
   * True once this stream can no longer accept input (closed, or the
   * framework ended the input queue).
   */
  get isRetired(): boolean {
    return this.closed || this.input.closed;
  }

  constructor(sttImpl: SpekoSTT, opts: SpekoSpeechStreamOptions) {
    super(sttImpl);
    this.#sttImpl = sttImpl;
    this.#opts = opts;
    this.#language = asLanguageCode(opts.language);
    this.#policy = { ...DEFAULT_RECONNECT_POLICY, ...(opts.reconnect ?? {}) };
    this.#createWebSocket = opts.createWebSocket ?? defaultCreateWebSocket;
  }

  protected async run(): Promise<void> {
    try {
      await this.#runUntilDone();
    } finally {
      this.#logSummary();
    }
  }

  override close(): void {
    super.close();
    this.#stopConnection?.();
    // Fallback summary for a wedged connection: run()'s finally logs the
    // complete counters first when the loop unwinds promptly (#summaryLogged
    // dedupes); this only fires if it never does.
    unrefTimer(setTimeout(() => this.#logSummary(), 250));
  }

  async #runUntilDone(): Promise<void> {
    // The framework feeds frames into `this.input`. We must drain it exactly
    // once across the whole session (it can't be re-iterated), so the input
    // iterator lives outside the reconnect loop: a reconnect resumes consuming
    // from wherever the previous socket left off.
    const inputIterator = this.input[Symbol.asyncIterator]();
    let inputDone = false;
    let consecutiveFailures = 0;
    // Total reconnects across the whole call - the lifetime cap (#13) so a
    // connection that flaps every ~healthyMs can't reset the consecutive budget
    // forever and churn for the entire call.
    let totalReconnects = 0;
    // Whether ANY connection in this stream's life carried real audio. Surfaced
    // in the give-up log so a never-heard stream (leaked/duplicate, or an
    // unsubscribed caller track) is distinguishable from a genuinely failing
    // live call.
    let everPumpedAudio = false;

    // The edge expects session.configure soon after the upgrade, and it must
    // declare the input format, so no socket opens before the first frame:
    // a participant who publishes late is not refused for being silent.
    if (!(await this.#awaitFirstFrame(inputIterator))) return;

    while (!this.closed && !inputDone) {
      const connectionStartedAt = Date.now();
      const progress = { audioPumped: false };
      try {
        inputDone = await this.#runOneConnection(inputIterator, progress);
        consecutiveFailures = 0; // clean end / success
      } catch (err) {
        // Loud, never fatal. Log for observability, then decide whether to
        // reconnect (with backoff) or give up (surfacing an error event).
        const error = err instanceof Error ? err : new Error(String(err));
        if (progress.audioPumped) everPumpedAudio = true;
        this.#emitError(error);
        if (this.closed) break;

        // A permanent close (auth/config/policy) will never recover. Giving it
        // the full reconnect budget just burns ~10-15s of caller-facing dead air
        // before the inevitable give-up - fail fast with a clear diagnostic (#11).
        if (isPermanentStreamError(error)) {
          this.#giveUp(error, everPumpedAudio, 'permanent');
          break;
        }

        // Lifetime cap (#13): a connection that recycles every ~healthyMs would
        // reset the consecutive budget on every survival and reconnect for the
        // whole call (deaf for a window each cycle). Bound TOTAL reconnects so a
        // chronic flap escalates instead of churning silently forever.
        totalReconnects += 1;
        if (totalReconnects > this.#policy.maxLifetime) {
          this.#giveUp(error, everPumpedAudio, 'flapping');
          break;
        }

        // Reset the budget ONLY when the dropped connection both stayed up a
        // healthy stretch AND actually carried audio. A connection that opened
        // but pumped ZERO audio - a leaked/duplicate stream, or a call whose
        // caller track never subscribed - is NOT healthy: healthyMs (~10s)
        // equals the upstream's no-audio idle timeout, so before this guard such
        // a stream 1011'd at ~10s, reset the budget purely by surviving, and
        // reconnected FOREVER (SPE-121: heavy 1011 spam, even on idle workers).
        // Requiring real audio means a no-audio stream exhausts the budget and
        // gives up after maxConsecutive instead of looping.
        if (Date.now() - connectionStartedAt >= this.#policy.healthyMs && progress.audioPumped) {
          consecutiveFailures = 0;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures > this.#policy.maxConsecutive) {
          this.#giveUp(error, everPumpedAudio, 'exhausted');
          break;
        }
        const backoffMs = reconnectBackoffMs(consecutiveFailures, this.#policy);
        this.#log(
          `[phase=retrying] reconnecting (attempt ${consecutiveFailures}/${this.#policy.maxConsecutive}, ` +
            `total=${totalReconnects}/${this.#policy.maxLifetime}, audioReceived=${everPumpedAudio}) ` +
            `in ${backoffMs}ms after: ${error.message}`,
        );
        await this.#sleep(backoffMs);
      }
    }

    // If we stopped reconnecting while audio is still flowing (we gave up), keep
    // draining the framework's input queue in the background so it can't grow
    // unbounded for the rest of the call - the base class's `pumpInput` keeps
    // feeding it regardless of whether `run()` is still consuming. A dead STT
    // stream must never wedge or balloon the job. Returning from `run()` also
    // closes the output queue (an implicit end-of-stream); we never re-throw - a
    // dead WS must not take down the call.
    if (!inputDone && !this.closed) {
      void this.#drainAfterGiveUp(inputIterator);
    }
  }

  /**
   * Open one router session: `session.configure` (declaring the input format),
   * wait for `session.ready`, then stream raw PCM and forward transcripts until
   * the input is exhausted and the router sends `session.closed`. Resolves
   * `true` when the input finished cleanly. Rejects on a failure with input
   * still pending (a PermanentStreamError when retrying cannot help).
   */
  /** Read the first audio frame (its format and the frame kept for sending); false when input ends first. */
  /**
   * The input queue's next item, shared across connections: at most one read
   * is outstanding, and an item a retired connection was waiting for stays
   * here for the next connection instead of being lost. Call #take() once
   * the item is used.
   */
  #next(
    inputIterator: AsyncIterator<AudioFrame | typeof stt.SpeechStream.FLUSH_SENTINEL>,
  ): Promise<IteratorResult<AudioFrame | typeof stt.SpeechStream.FLUSH_SENTINEL>> {
    this.#inflight ??= inputIterator.next();
    return this.#inflight;
  }

  #take(): void {
    this.#inflight = undefined;
  }

  async #awaitFirstFrame(
    inputIterator: AsyncIterator<AudioFrame | typeof stt.SpeechStream.FLUSH_SENTINEL>,
  ): Promise<boolean> {
    while (!this.closed) {
      const result = await this.#next(inputIterator);
      this.#take();
      if (result.done) return false;
      if (result.value === stt.SpeechStream.FLUSH_SENTINEL) continue;
      this.#pendingFrame = result.value;
      this.#format = { sampleRate: result.value.sampleRate, channels: result.value.channels };
      return true;
    }
    return false;
  }

  #runOneConnection(
    inputIterator: AsyncIterator<AudioFrame | typeof stt.SpeechStream.FLUSH_SENTINEL>,
    progress: { audioPumped: boolean },
  ): Promise<boolean> {
    const ws = this.#createWebSocket(routerWsUrl(this.#opts.routerUrl, '/v1/stt/stream'), this.#webSocketHeaders());
    ws.binaryType = 'arraybuffer';

    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      let inputFinished = false;
      let pumping = false;
      let opened = false;
      let openTimer: ReturnType<typeof setTimeout>;
      let readyTimer: ReturnType<typeof setTimeout> | undefined;
      // Answers the router still owes: one transcript.final per input.commit
      // (send times by commit_id, oldest first) and session.closed after
      // session.close. The oldest owed answer has a fixed deadline; other
      // traffic does not extend it.
      const owedCommits = new Map<string, number>();
      let commitSeq = 0;
      let commitIdsEchoed = false;
      let closeSentAt: number | undefined;
      let responseTimer: ReturnType<typeof setTimeout> | undefined;
      let markReady: () => void = () => {};
      let markStopped: () => void = () => {};
      const ready = new Promise<void>((r) => {
        markReady = r;
      });
      const stopped = new Promise<void>((r) => {
        markStopped = r;
      });

      const cleanup = () => {
        clearTimeout(openTimer);
        clearTimeout(readyTimer);
        clearTimeout(responseTimer);
        this.#stopConnection = undefined;
        markStopped();
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
      };
      const settle = (value: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(err);
      };
      this.#stopConnection = () => fail(new Error('Speko streaming STT stream closed'));

      // Watchdog: a socket that never opens would never fire open/close/error.
      openTimer = setTimeout(() => {
        if (!opened) {
          fail(
            new Error(
              `Speko streaming STT WebSocket did not open within ${this.#policy.openTimeoutMs}ms`,
            ),
          );
        }
      }, this.#policy.openTimeoutMs);
      unrefTimer(openTimer);

      /** Arm the deadline of the oldest owed answer, if any. */
      const armResponseDeadline = () => {
        clearTimeout(responseTimer);
        if (settled) return;
        const oldestCommit = owedCommits.values().next().value;
        let sentAt: number;
        let control: string;
        if (closeSentAt !== undefined && (oldestCommit === undefined || closeSentAt < oldestCommit)) {
          sentAt = closeSentAt;
          control = 'session.close';
        } else if (oldestCommit !== undefined) {
          sentAt = oldestCommit;
          control = 'input.commit';
        } else {
          return;
        }
        const ms = this.#policy.responseTimeoutMs;
        responseTimer = setTimeout(
          () => {
            if (inputFinished) endedWithoutClosed(`got no answer to ${control} within ${ms}ms`);
            else fail(new Error(`Speko streaming STT: no answer to ${control} within ${ms}ms`));
          },
          Math.max(0, sentAt + ms - Date.now()),
        );
        unrefTimer(responseTimer);
      };
      /** A non-interim final answers the commit it names, else (no echo) the oldest. */
      const answerCommit = (commitId: unknown) => {
        if (typeof commitId === 'string') owedCommits.delete(commitId);
        else if (!commitIdsEchoed) {
          const oldest = owedCommits.keys().next().value;
          if (oldest !== undefined) owedCommits.delete(oldest);
        }
        armResponseDeadline();
      };

      const sendFrame = (frame: AudioFrame) => {
        ws.send(pcmBytes(frame));
        this.#audioMsPumped += audioFrameDurationMs(frame);
        progress.audioPumped = true;
      };

      const pumpAudio = async () => {
        pumping = true;
        try {
          // session.configure must declare the input format, and streamed
          // audio has no header, so the first connection reads one frame first.
          if (this.#format === undefined) {
            while (true) {
              const result = await this.#next(inputIterator);
              if (settled) return;
              this.#take();
              if (result.done) {
                inputFinished = true;
                break;
              }
              if (result.value === stt.SpeechStream.FLUSH_SENTINEL) continue;
              this.#pendingFrame = result.value;
              this.#format = {
                sampleRate: result.value.sampleRate,
                channels: result.value.channels,
              };
              break;
            }
          }
          if (settled) return;
          if (this.#format === undefined) {
            // The call ended before any audio: nothing to transcribe.
            try {
              ws.close(1000, 'done');
            } catch {
              // ignore
            }
            settle(true);
            return;
          }
          if (ws.readyState !== WS_OPEN) return;
          // A socket that opened but never admits the session must not hang the call.
          readyTimer = setTimeout(
            () => fail(new Error(`Speko streaming STT: no session.ready within ${this.#policy.openTimeoutMs}ms`)),
            this.#policy.openTimeoutMs,
          );
          unrefTimer(readyTimer);
          ws.send(JSON.stringify(this.#configureFrame(this.#format)));
          // No audio before session.ready.
          await Promise.race([ready, stopped]);
          if (settled) return;

          if (this.#pendingFrame !== undefined) {
            sendFrame(this.#pendingFrame);
            this.#pendingFrame = undefined;
          }
          while (!inputFinished) {
            const result = await this.#next(inputIterator);
            // A retired connection leaves the item for its replacement.
            if (settled) return;
            this.#take();
            if (result.done) {
              inputFinished = true;
              break;
            }
            const value = result.value;
            if (value === stt.SpeechStream.FLUSH_SENTINEL) {
              if (sttFlushEndpointEnabled() && ws.readyState === WS_OPEN) {
                commitSeq += 1;
                const commitId = `c${commitSeq}`;
                ws.send(JSON.stringify({ type: 'input.commit', commit_id: commitId }));
                owedCommits.set(commitId, Date.now());
                armResponseDeadline();
              }
              continue;
            }
            if (ws.readyState !== WS_OPEN) {
              // Keep the frame for the next connection rather than dropping it.
              this.#pendingFrame = value;
              break;
            }
            sendFrame(value);
          }
          if (inputFinished && ws.readyState === WS_OPEN) {
            // The router finishes outstanding transcripts, then sends session.closed.
            ws.send(JSON.stringify({ type: 'session.close' }));
            closeSentAt = Date.now();
            armResponseDeadline();
          }
        } catch (err) {
          // A failure pumping audio (e.g. send on a closing socket) is
          // reconnectable; let onclose/onerror drive the outcome.
          this.#log(`audio pump error: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      ws.onopen = () => {
        opened = true;
        clearTimeout(openTimer);
        void pumpAudio();
      };

      ws.onmessage = (evt: MessageEvent) => {
        if (typeof evt.data !== 'string') return; // the router sends only text frames
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(evt.data) as Record<string, unknown>;
        } catch {
          return;
        }
        switch (frame['type']) {
          case 'session.ready':
            clearTimeout(readyTimer);
            commitIdsEchoed = frame['commit_ids'] === true;
            markReady();
            return;
          case 'transcript.delta':
            this.#emitTranscript(frame, false);
            return;
          case 'transcript.final':
            // An interim final closes part of a segment still being spoken.
            this.#emitTranscript(frame, true);
            if (frame['interim'] !== true && owedCommits.size > 0) answerCommit(frame['commit_id']);
            return;
          case 'session.closed':
            if (inputFinished && owedCommits.size > 0) {
              // Every commit is owed one final: closing first means the last
              // transcript is lost, and the consumed audio cannot be resent.
              this.#surfaceSessionError(
                new Error(
                  `Speko streaming STT session closed with ${owedCommits.size} input.commit unanswered; the last words may be lost`,
                ),
              );
              settle(true);
            } else if (inputFinished) {
              settle(true);
            } else {
              // The router ended the session while audio is still flowing.
              fail(new Error('Speko streaming STT session closed mid-call'));
            }
            return;
          case 'error': {
            const body = (frame['error'] ?? {}) as RouterErrorBody;
            const detail = `${body.code ?? 'unknown'}: ${body.message ?? 'no message'}`;
            if (inputFinished) {
              // The audio is consumed: a new session could not resend it, so
              // report the loss once instead of reconnecting to nothing.
              this.#surfaceSessionError(
                new Error(`Speko streaming STT failed after the input ended (${detail}); the last words may be lost`),
              );
              settle(true);
              return;
            }
            this.#log(`[phase=retrying] router error frame: ${detail}`);
            // The router says whether the same session could succeed again;
            // a non-retryable error (auth, credit, invalid config) never will.
            fail(
              body.retryable === false
                ? new PermanentStreamError(`Speko streaming STT refused (${detail})`)
                : new Error(`Speko streaming STT failed (${detail})`),
            );
            return;
          }
          default:
            // usage.updated and anything newer: informational.
            return;
        }
      };

      // The input is over but session.closed never came: the provider's last
      // words may be lost, and the consumed audio cannot be sent again.
      const endedWithoutClosed = (how: string) => {
        this.#surfaceSessionError(
          new Error(`Speko streaming STT ${how} before session.closed; the last words may be lost`),
        );
        settle(true);
        try {
          ws.close();
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (inputFinished) {
          endedWithoutClosed('socket failed');
        } else {
          fail(new Error('Speko streaming STT WebSocket error'));
        }
      };

      ws.onclose = (evt: CloseEvent) => {
        if (PERMANENT_WS_CLOSE_CODES.has(evt.code)) {
          fail(
            new PermanentStreamError(
              `Speko streaming STT WebSocket closed permanently (code ${evt.code})`,
            ),
          );
          return;
        }
        if (!pumping) {
          fail(new Error(`Speko streaming STT WebSocket closed before open (code ${evt.code})`));
          return;
        }
        if (inputFinished) {
          endedWithoutClosed(`socket closed (code ${evt.code})`);
          return;
        }
        fail(new Error(`Speko streaming STT WebSocket closed unexpectedly (code ${evt.code})`));
      };
    });
  }

  #configureFrame(format: { sampleRate: number; channels: number }) {
    return {
      type: 'session.configure' as const,
      audio: { encoding: 'pcm_s16le', sample_rate_hz: format.sampleRate, channels: format.channels },
      language: this.#opts.language,
      ...(this.#opts.routing !== undefined && { routing: routingWire(this.#opts.routing) }),
      ...((this.#opts.keywords !== undefined || this.#opts.diarization || this.#opts.languageIdentification) && {
        options: {
          ...(this.#opts.keywords !== undefined && { keywords: [...this.#opts.keywords] }),
          ...(this.#opts.diarization && { diarization: true }),
          ...(this.#opts.languageIdentification && { language_identification: true }),
        },
      }),
    };
  }

  #webSocketHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.#opts.apiKey}`,
      'User-Agent': USER_AGENT,
      // Required on the upgrade. One per connection: a reconnect is a new
      // session, and reusing a key would be refused as already started.
      'Idempotency-Key': globalThis.crypto.randomUUID(),
    };
  }

  #emitTranscript(frame: Record<string, unknown>, isFinal: boolean): void {
    if (this.queue.closed) return;
    this.#framesReceived += 1;
    if (isFinal) this.#finalsReceived += 1;
    const text = typeof frame['text'] === 'string' ? frame['text'] : '';
    // A final answering a commit may be empty. Outside speech it carries
    // nothing; inside speech it still closes the turn.
    if (!text && (!isFinal || !this.#speaking)) {
      if (isFinal) this.#emptyFinalsDropped += 1;
      return;
    }
    const rawSegments = frame['segments'];
    const segments = Array.isArray(rawSegments)
      ? (rawSegments as RouterSegment[]).filter((segment) => segment && typeof segment === 'object')
      : [];
    const timed = segments.filter((segment) => Number.isFinite(segment.start_ms) && Number.isFinite(segment.end_ms));
    const words = timedRouterWords(frame['words']);
    const speechData: stt.SpeechData = {
      text,
      startTime: words[0]?.startTime ?? (timed.length > 0 ? timed[0]!.start_ms! / 1000 : 0),
      endTime: words.at(-1)?.endTime ?? (timed.length > 0 ? timed[timed.length - 1]!.end_ms! / 1000 : 0),
      confidence: providerConfidence(frame['confidence']) ?? 1,
      ...transcriptLabels(segments, this.#language, frame['speaker']),
      ...(words.length > 0 && { words }),
    };
    if (!this.#speaking) {
      this.#speaking = true;
      this.queue.put({ type: stt.SpeechEventType.START_OF_SPEECH });
    }
    if (isFinal) {
      this.queue.put({ type: stt.SpeechEventType.FINAL_TRANSCRIPT, alternatives: [speechData] });
      this.#transcriptsEmitted += 1;
      // The turn stays open until the segment's last final.
      if (frame['interim'] !== true) {
        this.#speaking = false;
        this.queue.put({ type: stt.SpeechEventType.END_OF_SPEECH });
      }
    } else {
      this.queue.put({ type: stt.SpeechEventType.INTERIM_TRANSCRIPT, alternatives: [speechData] });
      this.#transcriptsEmitted += 1;
    }
  }

  #emitError(error: Error): void {
    // Per-failure observability. The run() loop owns recovery (reconnect with
    // backoff); a permanent give-up additionally surfaces a session error via
    // #giveUp. The loud log is the per-attempt channel.
    this.#log(`error: ${error.message}`);
  }

  /**
   * Reconnects are exhausted with audio still flowing. Log loudly AND surface a
   * recoverable:false error to the AgentSession so the call doesn't just go
   * silently deaf - the session's error handler sees a real STT error event.
   */
  #giveUp(
    error: Error,
    audioReceived: boolean,
    reason: 'exhausted' | 'permanent' | 'flapping' = 'exhausted',
  ): void {
    this.#log(
      `[phase=fatal] giving up (reason=${reason}, audioReceived=${audioReceived}) - the live ` +
        `session will stop receiving transcripts (last error: ${error.message})`,
    );
    this.#surfaceSessionError(
      new Error(`Speko streaming STT permanently lost (${reason}): ${error.message}`),
    );
  }

  /**
   * Emit the framework's `stt_error` event on the STT instance so the
   * AgentSession's error handler observes it. We can't throw from run() (it's
   * fire-and-forget via startSoon -> unhandled rejection) and the base class's
   * emitError is private, so this is the safe surfacing path. Best-effort:
   * surfacing must never break the run loop.
   */
  #surfaceSessionError(error: Error): void {
    try {
      this.#sttImpl.emit('error', buildSttErrorEvent(this.label, error));
    } catch {
      // ignore - observability must not take down the call
    }
  }

  /** A real timer-backed sleep - guarantees the reconnect loop yields the event loop. */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      unrefTimer(setTimeout(resolve, ms));
    });
  }

  /**
   * After giving up, keep consuming `this.input` to nowhere until the stream is
   * closed. The base class's pumpInput keeps feeding the queue for the rest of
   * the call; draining it prevents unbounded growth without re-opening a socket.
   */
  async #drainAfterGiveUp(
    inputIterator: AsyncIterator<AudioFrame | typeof stt.SpeechStream.FLUSH_SENTINEL>,
  ): Promise<void> {
    try {
      while (!this.closed) {
        const { done } = await this.#next(inputIterator);
        this.#take();
        if (done) break;
      }
    } catch {
      // Stream torn down - nothing to do.
    }
  }

  #log(message: string): void {
    // Loud, per the spec - a streaming-STT failure should be obvious in logs.
    // Tag with the session id (when known) so a 1011 storm in aggregated logs
    // can be attributed to a specific call rather than being un-bucketable
    // (SPE-121).
    const sessionId = this.#opts.sessionId;
    const tag = sessionId ? `speko.SpeechStream ${sessionId}` : 'speko.SpeechStream';
    console.error(`[${tag}] ${message}`);
  }

  #logSummary(): void {
    if (this.#summaryLogged) return;
    this.#summaryLogged = true;
    const summary = {
      marker: 'stt_stream_summary',
      label: this.label,
      sessionId: this.#opts.sessionId ?? null,
      framesReceived: this.#framesReceived,
      finalsReceived: this.#finalsReceived,
      emptyFinalsDropped: this.#emptyFinalsDropped,
      transcriptsEmitted: this.#transcriptsEmitted,
      audioMsPumped: Math.round(this.#audioMsPumped),
    };
    const line = JSON.stringify(summary);
    if (summary.transcriptsEmitted === 0 && this.#audioMsPumped > 15_000) {
      console.warn(line);
    } else {
      console.info(line);
    }
  }
}

/** Raw PCM bytes backing a frame's Int16 samples, offset/length-safe. */
function pcmBytes(frame: AudioFrame): Uint8Array<ArrayBuffer> {
  const data = frame.data;
  return new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
}

function audioFrameDurationMs(frame: AudioFrame): number {
  return frame.sampleRate > 0 ? (frame.samplesPerChannel / frame.sampleRate) * 1000 : 0;
}
