import type { VAD } from '@livekit/agents';
import { stt, type tokenize, tts } from '@livekit/agents';
import type { FunctionTool, ProviderOptions, Routing, Speko } from '@spekoai/sdk';

import { SpekoLLM, type SpekoLLMOptions } from './llm.js';
import { createDefaultSentenceTokenizer } from './sentence-tokenizer.js';
import { SpekoSTT, type SpekoSTTOptions } from './stt.js';
import { SpekoTTS, type SpekoTTSOptions } from './tts.js';

export interface CreateSpekoComponentsOptions {
  /** Initialised Speko client from `@spekoai/sdk`, built with the router host. */
  speko: Speko;
  /** BCP-47 language of the call, used by STT and TTS. */
  language: string;
  /** The router's routing for each stage. A stage left out is routed by the router. */
  routing?: { stt?: Routing; llm?: Routing; tts?: Routing };
  /** Optional Speko voice session id, used only to tag log lines. */
  sessionId?: string;
  /**
   * VAD used for turn detection, and in batch mode to cut the audio into
   * utterances. Typically `await silero.VAD.load()`.
   */
  vad: VAD;
  /** Voice id for the TTS. Optional in auto routing. */
  voice?: string;
  /** Optional sentence tokenizer for TTS chunking. Defaults to the built-in one. */
  sentenceTokenizer?: tokenize.SentenceTokenizer;
  /** Optional LLM tuning sent on every turn. */
  llm?: Pick<SpekoLLMOptions, 'temperature' | 'maxTokens'>;
  /** Tools sent on every turn besides LiveKit's runtime tools. */
  tools?: FunctionTool[];
  /** Optional TTS tuning, fixed for the lifetime of the bundle. */
  ttsOptions?: { sampleRate?: number; providerOptions?: ProviderOptions };
  /** Domain words to bias STT toward on eligible models. */
  sttKeywords?: string[];
  sttDiarization?: boolean;
  sttWordTimestamps?: boolean;
  sttLanguageIdentification?: boolean;
  /**
   * Use the router's streaming STT WebSocket (`GET /v1/stt/stream`) instead of
   * one batch upload per VAD-bounded utterance. Defaults to `true`.
   */
  sttStreaming?: boolean;
  /**
   * The Speko router host (`SPEKO_ROUTER_URL`). The TTS and the streaming STT
   * open their own sockets to it: the Speko client does not expose its hosts.
   */
  routerUrl: string;
  /** Speko API key (`sk_speko_...`), for the same sockets. */
  apiKey: string;
  /** Optional SpekoLLM generation lifecycle hook. */
  onGenerationStarted?: SpekoLLMOptions['onGenerationStarted'];
  /** Optional SpekoLLM abort lifecycle hook. */
  onGenerationAborted?: SpekoLLMOptions['onGenerationAborted'];
}

export interface SpekoComponents {
  /** Streaming `SpekoSTT` by default; the `stt.StreamAdapter`-wrapped batch STT when `sttStreaming` is false. */
  stt: stt.STT;
  /** LLM on the router's `/v1/llm/responses`. */
  llm: SpekoLLM;
  /** TTS on the router's `/v1/tts/stream`, wrapped with `tts.StreamAdapter(..., sentenceTokenizer)`. */
  tts: tts.StreamAdapter;
}

class BatchSpeechStreamAdapter extends stt.StreamAdapter {
  constructor(recognizer: SpekoSTT, vad: VAD) {
    super(recognizer, vad);
    this.updateCapabilities({ alignedTranscript: recognizer.capabilities.alignedTranscript ?? false });
  }
}

/**
 * Build a `{ stt, llm, tts }` bundle for a LiveKit `voice.AgentSession`, all
 * three on the Speko router. `tts` is wrapped with `tts.StreamAdapter` and a
 * sentence tokenizer, so the reply is synthesized one sentence at a time.
 *
 * @example
 * ```ts
 * import { voice, defineAgent } from '@livekit/agents';
 * import * as silero from '@livekit/agents-plugin-silero';
 * import { Speko } from '@spekoai/sdk';
 * import { createSpekoComponents } from '@spekoai/adapter-livekit';
 *
 * const apiKey = process.env.SPEKO_API_KEY!;
 * const routerUrl = process.env.SPEKO_ROUTER_URL!;
 *
 * export default defineAgent({
 *   prewarm: async (proc) => {
 *     proc.userData.vad = await silero.VAD.load();
 *   },
 *   entry: async (ctx) => {
 *     const speko = new Speko({ apiKey, routerUrl });
 *     const vad = ctx.proc.userData.vad as silero.VAD;
 *     const { stt, llm, tts } = createSpekoComponents({
 *       speko,
 *       vad,
 *       language: 'en-US',
 *       routing: { llm: { mode: 'auto', objective: 'latency' } },
 *       routerUrl,
 *       apiKey,
 *     });
 *     const session = new voice.AgentSession({ vad, stt, llm, tts });
 *     await session.start({ agent: new voice.Agent({ instructions: 'Be helpful.' }), room: ctx.room });
 *     await ctx.connect();
 *   },
 * });
 * ```
 */
export function createSpekoComponents(options: CreateSpekoComponentsOptions): SpekoComponents {
  const sttStreaming = options.sttStreaming ?? true;
  if (!options.routerUrl || !options.apiKey) {
    throw new Error(
      'createSpekoComponents: routerUrl and apiKey are required (the TTS and streaming STT open their ' +
        'own sockets to the router). Pass routerUrl: process.env.SPEKO_ROUTER_URL, apiKey: process.env.SPEKO_API_KEY.',
    );
  }

  const sttOptions: SpekoSTTOptions = {
    speko: options.speko,
    language: options.language,
    ...(options.routing?.stt !== undefined && { routing: options.routing.stt }),
    ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
    ...(options.sttKeywords !== undefined &&
      options.sttKeywords.length > 0 && { keywords: options.sttKeywords }),
    ...(options.sttWordTimestamps !== undefined && { wordTimestamps: options.sttWordTimestamps }),
    ...(options.sttDiarization !== undefined && { diarization: options.sttDiarization }),
    ...(options.sttLanguageIdentification !== undefined && { languageIdentification: options.sttLanguageIdentification }),
    ...(sttStreaming && { streaming: true, routerUrl: options.routerUrl, apiKey: options.apiKey }),
  };
  const llmOptions: SpekoLLMOptions = {
    speko: options.speko,
    ...(options.routing?.llm !== undefined && { routing: options.routing.llm }),
    ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
    ...(options.llm?.temperature !== undefined && { temperature: options.llm.temperature }),
    ...(options.llm?.maxTokens !== undefined && { maxTokens: options.llm.maxTokens }),
    ...(options.tools !== undefined && { tools: options.tools }),
    ...(options.onGenerationStarted !== undefined && { onGenerationStarted: options.onGenerationStarted }),
    ...(options.onGenerationAborted !== undefined && { onGenerationAborted: options.onGenerationAborted }),
  };
  const ttsOptions: SpekoTTSOptions = {
    routerUrl: options.routerUrl,
    apiKey: options.apiKey,
    language: options.language,
    ...(options.routing?.tts !== undefined && { routing: options.routing.tts }),
    ...(options.voice !== undefined && { voice: options.voice }),
    ...(options.ttsOptions?.sampleRate !== undefined && { sampleRate: options.ttsOptions.sampleRate }),
    ...(options.ttsOptions?.providerOptions !== undefined && {
      providerOptions: options.ttsOptions.providerOptions,
    }),
    ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
  };

  const spekoSTT = new SpekoSTT(sttOptions);
  const spekoLLM = new SpekoLLM(llmOptions);
  const spekoTTS = new SpekoTTS(ttsOptions);

  // retainFormat keeps inter-sentence whitespace so the agent transcript (built
  // by concatenating these tokens) doesn't glue sentences together.
  const sentenceTokenizer = options.sentenceTokenizer ?? createDefaultSentenceTokenizer();

  return {
    stt: sttStreaming ? spekoSTT : new BatchSpeechStreamAdapter(spekoSTT, options.vad),
    llm: spekoLLM,
    tts: new tts.StreamAdapter(spekoTTS, sentenceTokenizer),
  };
}
