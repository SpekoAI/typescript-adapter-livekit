# Migrating from 0.x to 1.0

1.0 runs on `@spekoai/sdk` 1.x and the Speko router. It is published under
the `next` dist-tag: `npm install @spekoai/adapter-livekit@next @spekoai/sdk@next`.

## Client and hosts

| 0.x | 1.0 |
|---|---|
| `new Speko({ apiKey, baseUrl })` against the API host | `new Speko({ apiKey, routerUrl })`: every adapter call goes to the router (`SPEKO_ROUTER_URL`) with an `sk_speko_` key |
| `sttBaseUrl`, `sttApiKey` (streaming STT only) | `routerUrl`, `apiKey`, always required: the TTS and streaming STT open their own sockets to the router |
| `new SpekoTTS({ speko, ... })` | `new SpekoTTS({ routerUrl, apiKey, ... })` |
| `baseUrl` on `SpekoSTT` | `routerUrl` |

## Options

| 0.x | 1.0 |
|---|---|
| `intent: { language, optimizeFor }` | `language` (required), and `routing` per stage: `routing: { stt?, llm?, tts? }` on `createSpekoComponents`, `routing` on each class |
| `optimizeFor: 'latency'` (and the other values) | `routing: { mode: 'auto', objective: 'latency' }` |
| `constraints` (allowed or pinned providers) | `routing: { mode: 'auto', allow_providers, deny_providers }`, or `{ mode: 'explicit', provider, model }` to pin one model |
| Failover across providers | The router fails over inside an `auto` routing's provider set; `explicit` routing has none |
| `sttOptions.keywords` | `sttKeywords` on eligible models; batch needs a router release with native file options |
| `sttOptions.language` (a provider language apart from the intent's) | Removed: `language` is the one language of the call |
| `ttsOptions.speed`, `ttsOptions.instructions` | `ttsOptions.providerOptions`, e.g. `{ cartesia: { speed: 1.1 } }` or `{ elevenlabs: { speed: 1.1 } }`; the router does not admit instructions yet |
| `sessionId` sent with each request for usage attribution | `sessionId` tags local log lines only |
| Registered tools for a LiveKit agent | Configure `new Speko({ apiKey, baseUrl, routerUrl })` with `speko:read`. `loadRegisteredTools(speko, agentId, handlers)` loads available definitions and exposes the names with worker handlers and supported object schemas. Pass the returned tools to the LiveKit Agent. Speko-managed execution requires a cell-admitted session and remains in that worker's tool path. |
| Peers `@livekit/agents` ^1.2, `@livekit/rtc-node` ^0.13 | `@livekit/agents` >=1.9.1 <2, `@livekit/rtc-node` ^1.1 (1.9.1 is the first LiveKit release that reports a failed TTS request without an unhandled rejection) |
| `ttsOptions` | `{ sampleRate?, providerOptions? }`; `providerOptions` is the router's `provider_options`, keyed by provider |

```ts
// 0.x
createSpekoComponents({
  speko,
  vad,
  intent: { language: 'en-US', optimizeFor: 'latency' },
  sttBaseUrl: SPEKO_BASE_URL,
  sttApiKey: SPEKO_API_KEY,
});

// 1.0
createSpekoComponents({
  speko, // new Speko({ apiKey, routerUrl })
  vad,
  language: 'en-US',
  routing: { llm: { mode: 'auto', objective: 'latency' } },
  routerUrl,
  apiKey,
});
```

## Behavior

- TTS streams 16-bit mono PCM at `ttsOptions.sampleRate` from every provider
  over the router's `/v1/tts/stream`, played as it arrives as in 0.x; the 0.x
  WAV, MP3 and resampling paths are gone.
- Live STT maps the router's optional provider confidence and timed words onto
  LiveKit's speech alternatives. When the provider sends no confidence, the
  adapter uses the existing default of 1. Native streaming still advertises
  an unaligned transcript capability to LiveKit.
- Errors follow the router: its `retryable` flag decides whether LiveKit
  retries a request.
- Batch STT can ask for word timing with `sttWordTimestamps`. `sttDiarization`
  requests speaker labels in either mode, and `sttLanguageIdentification` requests
  spoken-language labels with an explicit Soniox `stt-rt-v5` or `stt-rt-v6`
  route. Batch options require SDK 1.0.0 built with native file options and
  the matching router and Cell releases. Live keywords and diarization
  exclude Deepgram until those routes have priced variants.
  Batch transcription uses the provider score when available and defaults to 1.
