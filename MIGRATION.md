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
| `sttKeywords` with any STT | Streaming STT only; with `sttStreaming: false` it throws |
| Registered (webhook or builtin) tools run by the Speko server | Removed. Pass function tools (`tools`) or LiveKit tools; your worker runs them |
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
- Errors follow the router: its `retryable` flag decides whether LiveKit
  retries a request.
- STT reports no confidence (always 1) and no word alignment; times come from
  the router's segments.
