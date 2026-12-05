import { type APIConnectOptions, DEFAULT_API_CONNECT_OPTIONS, llm, log } from '@livekit/agents';
import type {
  FunctionTool,
  InputItem,
  RouterUsage,
  Routing,
  Speko,
  StopReason,
} from '@spekoai/sdk';

import { isAbortError, SpekoAdapterError, toFrameworkApiError } from './errors.js';

export { SpekoAdapterError };

/** Default answer budget. The router reserves credit for it, so keep it near a spoken turn. */
const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

export interface SpekoLLMGenerationInfo {
  epoch: number;
  at: number;
}

export interface SpekoLLMOptions {
  speko: Speko;
  /** The router's routing for every turn. Omitted, the router picks. */
  routing?: Routing;
  /** 0 to 2. Omitted, the model's default. */
  temperature?: number;
  /** `max_output_tokens` of each turn. Defaults to 1024. */
  maxTokens?: number;
  /** Tools sent on every turn besides those of LiveKit's `ToolContext`. Runtime tools win on a name clash. */
  tools?: readonly FunctionTool[];
  /** Optional Speko voice session id, used only to tag log lines. */
  sessionId?: string;
  /**
   * Called when a new `.chat()` stream is created. Epochs are per SpekoLLM
   * instance and strictly increase from 1.
   */
  onGenerationStarted?: (info: SpekoLLMGenerationInfo) => void;
  /**
   * Called when a `.chat()` stream exits through the framework abort path
   * (typically barge-in). Not called for completed or faulted generations.
   */
  onGenerationAborted?: (info: SpekoLLMGenerationInfo) => void;
}

/**
 * LiveKit Agents LLM adapter on the Speko router
 * (`POST /v1/llm/responses` streamed, through `speko.completeStream`).
 * Text deltas are queued as they arrive; function calls are queued when the
 * router completes each call item. The router has no tool choice and no
 * parallel-call switch, so LiveKit's `toolChoice` and `parallelToolCalls` are
 * not sent.
 */
export class SpekoLLM extends llm.LLM {
  readonly #options: SpekoLLMOptions;
  #generationEpoch = 0;

  constructor(options: SpekoLLMOptions) {
    super();
    const maxTokens = options.maxTokens;
    if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1)) {
      throw new Error('SpekoLLM: maxTokens must be a positive whole number');
    }
    this.#options = options;
  }

  override label(): string {
    return 'speko.LLM';
  }

  override get provider(): string {
    return 'speko';
  }

  override get model(): string {
    return 'speko-router';
  }

  override chat(params: {
    chatCtx: llm.ChatContext;
    toolCtx?: llm.ToolContextLike;
    connOptions?: APIConnectOptions;
    parallelToolCalls?: boolean;
    toolChoice?: llm.ToolChoice;
    extraKwargs?: Record<string, unknown>;
  }): llm.LLMStream {
    return new SpekoLLMStream(this, {
      generation: this.#nextGeneration(),
      chatCtx: params.chatCtx,
      toolCtx: params.toolCtx,
      connOptions: params.connOptions ?? DEFAULT_API_CONNECT_OPTIONS,
      options: this.#options,
    });
  }

  #nextGeneration(): SpekoLLMGenerationInfo {
    const generation = { epoch: (this.#generationEpoch += 1), at: Date.now() };
    const hook = this.#options.onGenerationStarted;
    if (hook !== undefined) {
      try {
        hook(generation);
      } catch (err) {
        log().warn(
          { error: err instanceof Error ? err.message : String(err), epoch: generation.epoch },
          '[SpekoLLM] generation-start-hook:error',
        );
      }
    }
    return generation;
  }
}

interface SpekoLLMStreamArgs {
  generation: SpekoLLMGenerationInfo;
  chatCtx: llm.ChatContext;
  toolCtx?: llm.ToolContextLike;
  connOptions: APIConnectOptions;
  options: SpekoLLMOptions;
}

class SpekoLLMStream extends llm.LLMStream {
  readonly #options: SpekoLLMOptions;
  readonly #generation: SpekoLLMGenerationInfo;

  constructor(parent: SpekoLLM, args: SpekoLLMStreamArgs) {
    super(parent, { chatCtx: args.chatCtx, toolCtx: args.toolCtx, connOptions: args.connOptions });
    this.#options = args.options;
    this.#generation = args.generation;
  }

  protected async run(): Promise<void> {
    try {
      await this.#complete();
    } catch (err) {
      // The framework aborts an in-flight turn when the user starts speaking:
      // a normal barge-in, so return cleanly and let the next turn proceed.
      if (this.abortController.signal.aborted || isAbortError(err)) {
        if (isAbortError(err)) {
          log().info('[SpekoLLM] complete:aborted (barge-in)');
        } else {
          // Aborted, but a real fault surfaced during teardown: keep it visible.
          log().warn(
            { error: err instanceof Error ? err.message : String(err) },
            '[SpekoLLM] complete:error-during-abort',
          );
        }
        this.#notifyGenerationAborted();
        return;
      }
      // A classified APIError lets the framework's retry loop re-issue the turn.
      throw toFrameworkApiError(err);
    }
  }

  #notifyGenerationAborted(): void {
    const hook = this.#options.onGenerationAborted;
    if (hook === undefined) return;
    try {
      hook({ epoch: this.#generation.epoch, at: Date.now() });
    } catch (err) {
      log().warn(
        { error: err instanceof Error ? err.message : String(err), epoch: this.#generation.epoch },
        '[SpekoLLM] generation-abort-hook:error',
      );
    }
  }

  async #complete(): Promise<void> {
    // Without these logs a turn that queues nothing looks like a silent
    // session. Grep the worker for `[SpekoLLM]` for the per-turn timeline.
    const logger = log();
    const requestId = globalThis.crypto.randomUUID();
    const t0 = Date.now();
    const { speko, routing, temperature, maxTokens, sessionId } = this.#options;

    const input = chatContextToSpeko(this.chatCtx);
    if (input.length === 0) {
      logger.error(
        { requestId, chatCtxItems: this.chatCtx.items.length },
        '[SpekoLLM] complete:invalid-context',
      );
      throw new SpekoAdapterError('SpekoLLM: ChatContext produced no convertible items', 'INVALID_CONTEXT');
    }
    const tools = mergeTools(this.#options.tools, toolCtxToSpekoTools(this.toolCtx));

    logger.info(
      { requestId, sessionId, itemCount: input.length, toolCount: tools?.length ?? 0 },
      '[SpekoLLM] complete:start',
    );

    let stopReason: StopReason | undefined;
    let usage: RouterUsage | undefined;
    let textLength = 0;
    let toolCallCount = 0;
    try {
      for await (const event of speko.completeStream({
        input,
        max_output_tokens: maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        ...(routing !== undefined && { routing }),
        ...(tools !== undefined && { tools }),
        ...(temperature !== undefined && { temperature }),
        signal: this.abortController.signal,
      })) {
        if (event.type === 'response.text.delta') {
          if (event.delta.length === 0) continue;
          textLength += event.delta.length;
          this.queue.put({
            id: requestId,
            delta: { role: 'assistant', content: event.delta },
          });
        } else if (event.type === 'response.item.completed' && event.item.type === 'function_call') {
          toolCallCount += 1;
          this.queue.put({
            id: requestId,
            delta: {
              role: 'assistant',
              toolCalls: [
                llm.FunctionCall.create({
                  callId: event.item.call_id,
                  name: event.item.name,
                  args: event.item.arguments,
                }),
              ],
            },
          });
        } else if (event.type === 'response.completed') {
          stopReason = event.stop_reason;
          usage = event.usage;
        }
      }
    } catch (err) {
      // run() owns abort handling and classification; log genuine faults only.
      if (!(this.abortController.signal.aborted || isAbortError(err))) {
        logger.error(
          { requestId, elapsedMs: Date.now() - t0, error: err instanceof Error ? err.message : String(err) },
          '[SpekoLLM] complete:error',
        );
      }
      throw err;
    }

    logger.info(
      { requestId, elapsedMs: Date.now() - t0, stopReason, textLength, toolCallCount, usage },
      '[SpekoLLM] complete:response',
    );

    // No text and no call would leave the session silent with no error.
    if (textLength === 0 && toolCallCount === 0) {
      throw new SpekoAdapterError('SpekoLLM: the router returned no text and no function calls', 'EMPTY_COMPLETION');
    }

    if (usage !== undefined) {
      const promptTokens = usage.input_tokens ?? 0;
      const completionTokens = usage.output_tokens ?? 0;
      this.queue.put({
        id: requestId,
        delta: { role: 'assistant' },
        usage: {
          promptTokens,
          completionTokens,
          promptCachedTokens: usage.cached_input_tokens ?? 0,
          totalTokens: promptTokens + completionTokens,
        },
      });
    }
  }
}

/** Tools of LiveKit's `ToolContext` as router function tools; undefined when there are none. */
function toolCtxToSpekoTools(toolCtx: llm.ToolContextLike | undefined): FunctionTool[] | undefined {
  if (!toolCtx) return undefined;
  // ToolContext is a class as of @livekit/agents 1.5: read the name->tool map
  // through functionTools, not Object.entries on the instance.
  const tools: FunctionTool[] = [];
  for (const [name, fn] of Object.entries(llm.toToolContext(toolCtx).functionTools)) {
    if (!llm.isFunctionTool(fn)) continue;
    tools.push({
      name,
      description: fn.description,
      parameters: llm.toJsonSchema(fn.parameters, false, false),
    });
  }
  return tools.length > 0 ? tools : undefined;
}

/** Configured tools merged with runtime ones; a runtime tool replaces a configured one of the same name. */
function mergeTools(
  configured: readonly FunctionTool[] | undefined,
  runtime: readonly FunctionTool[] | undefined,
): FunctionTool[] | undefined {
  const byName = new Map<string, FunctionTool>();
  for (const tool of configured ?? []) byName.set(tool.name, tool);
  for (const tool of runtime ?? []) byName.set(tool.name, tool);
  return byName.size > 0 ? [...byName.values()] : undefined;
}

/**
 * LiveKit's `ChatContext` as the router's input items, in order. Developer
 * messages become system messages; `FunctionCall` becomes a `function_call`
 * item and `FunctionCallOutput` a `function_result`. Empty messages and
 * handoff items are skipped.
 */
export function chatContextToSpeko(ctx: llm.ChatContext): InputItem[] {
  const items: InputItem[] = [];
  for (const item of ctx.items) {
    if (item instanceof llm.ChatMessage) {
      const text = item.textContent;
      if (!text) continue;
      const role =
        item.role === 'developer'
          ? 'system'
          : item.role === 'system' || item.role === 'user' || item.role === 'assistant'
            ? item.role
            : undefined;
      if (role === undefined) continue;
      items.push({ type: 'message', role, content: [{ type: 'text', text }] });
    } else if (item instanceof llm.FunctionCall) {
      items.push({ type: 'function_call', call_id: item.callId, name: item.name, arguments: item.args });
    } else if (item instanceof llm.FunctionCallOutput) {
      items.push({ type: 'function_result', call_id: item.callId, result: item.output });
    }
  }
  return items;
}
