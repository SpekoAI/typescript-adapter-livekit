# @spekoai/adapter-livekit

LiveKit Agents adapter for [Speko](https://speko.com): run your own LiveKit
agent worker and send its STT, LLM and TTS through the Speko router. The router
picks the provider for each request (or the one you pin) and fails over on its
side; you ship no provider API keys.

1.0 is built on `@spekoai/sdk` 1.x and the router API. It is published under
the `next` dist-tag. Upgrading from 0.x: see [MIGRATION.md](./MIGRATION.md).

## Install

```sh
npm install @spekoai/sdk@next @spekoai/adapter-livekit@next \
            @livekit/agents@1.11.1 @livekit/agents-plugin-silero@1.11.1 @livekit/rtc-node@^1.2.2
```

The peers are `@spekoai/sdk` ^1.0.0, `@livekit/agents` >=1.9.1 <2 and
`@livekit/rtc-node` ^1.1.0, so you control the versions you run against (keep
`@livekit/agents`, its plugins and `@livekit/rtc-node` at a set LiveKit
releases together; CI runs 1.11.1). Node 22 or newer.

## Usage

```ts
import {
  type JobContext,
  type JobProcess,
  ServerOptions,
  cli,
  defineAgent,
  voice,
} from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { Speko } from '@spekoai/sdk';
import { createSpekoComponents } from '@spekoai/adapter-livekit';
import { fileURLToPath } from 'node:url';

const apiKey = process.env.SPEKO_API_KEY!; // sk_speko_...
const routerUrl = process.env.SPEKO_ROUTER_URL!;

const speko = new Speko({ apiKey, routerUrl });

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },
  entry: async (ctx: JobContext) => {
    const vad = ctx.proc.userData.vad as silero.VAD;

    const { stt, llm, tts } = createSpekoComponents({
      speko,
      vad,
      language: 'en-US',
      routing: {
        llm: { mode: 'auto', objective: 'latency' },
        tts: { mode: 'explicit', provider: 'cartesia', model: 'sonic-3' },
      },
      // The TTS and the streaming STT open their own sockets to the router,
      // so they need its URL and the key: the Speko client keeps both private.
      routerUrl,
      apiKey,
    });

    const session = new voice.AgentSession({ vad, stt, llm, tts });
    await session.start({
      agent: new voice.Agent({ instructions: 'You are a helpful voice assistant. Be concise.' }),
      room: ctx.room,
    });
    await ctx.connect();
    session.generateReply({ instructions: 'Greet the user and offer your assistance.' });
  },
});

cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: 'speko-demo' }));
```

`createSpekoComponents` returns `{ stt, llm, tts }` for a `voice.AgentSession`:

- `stt`: a streaming `SpekoSTT` on the router's `GET /v1/stt/stream`
  WebSocket. With `sttStreaming: false` it is the batch `SpekoSTT` (one
  `POST /v1/stt/transcriptions` per VAD-bounded utterance) wrapped in
  `stt.StreamAdapter`.
- `llm`: `SpekoLLM` on `POST /v1/llm/responses`, streamed, with LiveKit's tools.
- `tts`: `SpekoTTS` on the router's `GET /v1/tts/stream` WebSocket, one
  session per sentence, wrapped in `tts.StreamAdapter` with a sentence
  tokenizer. Audio is played as it arrives, before the sentence is fully
  synthesized.

### Routing and fallback

Each stage takes the router's `routing` object (the `Routing` type from
`@spekoai/sdk`):

- `{ mode: 'auto', objective?, allow_providers?, deny_providers? }`: the router
  ranks providers (`objective` is `balanced`, `quality`, `latency` or
  `cost`; omitted means `balanced`) and fails over to the next one inside
  that set. This is the fallback: limit it with `allow_providers` or
  `deny_providers`.
- `{ mode: 'explicit', provider, model }`: one provider and model, no failover.

A stage left out of `routing` is routed `auto`/`balanced`. Only the chosen
arm's fields are sent: the router refuses fields of the other arm.

### Using the classes directly

```ts
import { SpekoLLM, SpekoSTT, SpekoTTS } from '@spekoai/adapter-livekit';
import { stt, tokenize, tts } from '@livekit/agents';

// Streaming STT: goes straight into the session.
const streamingSTT = new SpekoSTT({
  speko,
  language: 'en-US',
  streaming: true,
  routerUrl,
  apiKey,
  keywords: ['Speko'],
});

// Batch STT (the default for direct construction) must be wrapped.
const batchSTT = new stt.StreamAdapter(new SpekoSTT({ speko, language: 'en-US' }), vad);

const spekoLLM = new SpekoLLM({ speko, routing: { mode: 'auto', objective: 'quality' }, temperature: 0.7 });

const spekoTTS = new tts.StreamAdapter(
  new SpekoTTS({ routerUrl, apiKey, language: 'en-US', voice: 'f786b574-daa5-4673-aa0c-cbe3e8534c02', sampleRate: 24000 }),
  new tokenize.basic.SentenceTokenizer(),
);
```

## Behavior and limits

- **Keys and hosts.** Every call goes to the router with your `sk_speko_` key:
  the LLM and batch STT through `speko`, and the TTS and streaming STT
  sockets with the `routerUrl` and `apiKey` you pass. For registered tools, set
  the client's `baseUrl` (or `SPEKO_API_URL`) and use a key with `speko:read`.
  The sockets refuse, at construction, a `routerUrl` that is not an absolute
  http(s) URL and a key without the `sk_speko_` prefix.
- **No double runs.** Each LLM turn and each TTS sentence keeps one
  `Idempotency-Key` across LiveKit's retries, so a retry the router already
  admitted is refused rather than run and billed twice. Once text, a tool call
  or audio has reached LiveKit, a failure is not retried at all. Tool calls are
  handed to LiveKit only when the response completes.
- **STT keywords** (at most 100 terms of at most 64 characters) are sent to
  eligible models. Batch keywords, speaker labels and word timing require
  a supporting router and Cell release and SDK 1.0.0 built with native file
  options. Live keywords and diarization exclude Deepgram while its paid
  variants are unavailable. Live language identification requires a signed
  explicit Soniox `stt-rt-v5` or `stt-rt-v6` profile.
- **STT input.** Mono 16-bit PCM at the rate of the LiveKit frames; the
  streaming session declares that rate in `session.configure`, so the socket
  opens when the first frame arrives. An interim final (part of a long segment)
  is emitted as a final transcript without ending the turn.
- **STT resilience.** A dropped socket reconnects with jittered backoff as a
  new router session. Close codes 4400, 4401 and 1008, and a router `error`
  frame with `retryable: false`, end the stream at once; giving up emits a
  `recoverable: false` `stt_error` on the STT. With
  `SPEKO_STT_FLUSH_ENDPOINT=true`, a flush (`SpekoSTT.flushActiveStreams()` at
  end of speech) sends `input.commit`, which the router answers with one
  final transcript.
- **TTS output.** 16-bit mono PCM at `ttsOptions.sampleRate` (8000 to 192000,
  default 24000), queued in 20 ms frames as the router streams it. The router
  returns exactly that format, so nothing is decoded or resampled. Each
  sentence's session closes only after its `utterance.done`, so a barge-in
  can still cancel it (`input.cancel`).
- **LLM.** `max_output_tokens` defaults to 1024 (`llm.maxTokens`). The router
  has no tool choice or parallel-call switch, so LiveKit's `toolChoice` and
  `parallelToolCalls` are not sent, except that `toolChoice: 'none'` sends
  no tools for that turn. Otherwise tools passed to `createSpekoComponents`
  are sent on every turn next to LiveKit's runtime tools; a runtime tool wins
  on a name clash. Function calls reach LiveKit only once the router completes
  the whole response, so a cut stream never runs a tool.
- **Errors.** Router and SDK errors become LiveKit `APIError`s; the router's
  `retryable` verdict decides whether LiveKit retries.

## Development

```sh
npm install --no-save
npm run build
npm run typecheck
npm test
```

CI (`.github/workflows/ci.yml`) builds `@spekoai/sdk` from its `next` branch at
a pinned commit until 1.x is on npm.
