import { APITimeoutError, initializeLogger, llm } from '@livekit/agents';
import { type CompleteParams, type CompleteStreamEvent, type Speko, SpekoApiError } from '@spekoai/sdk';
import { describe, expect, it, vi } from 'vitest';

import { chatContextToSpeko, SpekoLLM, type SpekoLLMGenerationInfo } from './llm.js';

initializeLogger({ pretty: false, level: 'silent' });

function makeCtx(messages: { role: llm.ChatRole; content: string }[]): llm.ChatContext {
  const ctx = llm.ChatContext.empty();
  for (const m of messages) ctx.addMessage({ role: m.role, content: m.content });
  return ctx;
}

const text = (t: string) => [{ type: 'text', text: t }];

/** A Speko whose completeStream records its params and replays the given events. */
function fakeSpeko(events: CompleteStreamEvent[]) {
  const calls: CompleteParams[] = [];
  const speko = {
    async *completeStream(params: CompleteParams): AsyncIterableIterator<CompleteStreamEvent> {
      calls.push(params);
      for (const event of events) yield event;
    },
  } as unknown as Speko;
  return { speko, calls };
}

const completed = (usage = { input_tokens: 7, output_tokens: 3, cached_input_tokens: 2 }): CompleteStreamEvent => ({
  type: 'response.completed',
  stop_reason: 'stop',
  usage,
});

describe('chatContextToSpeko', () => {
  it('maps system, user and assistant messages to message items in order', () => {
    const ctx = makeCtx([
      { role: 'system', content: 'You are a bot.' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    expect(chatContextToSpeko(ctx)).toEqual([
      { type: 'message', role: 'system', content: text('You are a bot.') },
      { type: 'message', role: 'user', content: text('hi') },
      { type: 'message', role: 'assistant', content: text('hello') },
    ]);
  });

  it("maps developer messages to role 'system'", () => {
    const ctx = makeCtx([{ role: 'developer', content: 'Be terse.' }]);
    expect(chatContextToSpeko(ctx)).toEqual([{ type: 'message', role: 'system', content: text('Be terse.') }]);
  });

  it('skips messages with no text', () => {
    const ctx = llm.ChatContext.empty();
    ctx.addMessage({ role: 'user', content: [] });
    expect(chatContextToSpeko(ctx)).toEqual([]);
  });

  it('maps FunctionCall to function_call and FunctionCallOutput to function_result, in order', () => {
    const ctx = llm.ChatContext.empty();
    ctx.addMessage({ role: 'user', content: 'check tuesday' });
    ctx.insert(llm.FunctionCall.create({ callId: 'c1', name: 'check_availability', args: '{"day":"tuesday"}' }));
    ctx.insert(llm.FunctionCallOutput.create({ callId: 'c1', output: '["3pm","4pm"]', isError: false }));
    ctx.addMessage({ role: 'assistant', content: '3pm or 4pm?' });

    expect(chatContextToSpeko(ctx)).toEqual([
      { type: 'message', role: 'user', content: text('check tuesday') },
      { type: 'function_call', call_id: 'c1', name: 'check_availability', arguments: '{"day":"tuesday"}' },
      { type: 'function_result', call_id: 'c1', result: '["3pm","4pm"]' },
      { type: 'message', role: 'assistant', content: text('3pm or 4pm?') },
    ]);
  });
});

describe('SpekoLLM', () => {
  it('streams text deltas and sends input, routing, temperature, tools and the default max_output_tokens', async () => {
    const { speko, calls } = fakeSpeko([
      { type: 'response.created', response_id: 'resp_1' },
      { type: 'response.text.delta', output_index: 0, delta: 'Hel' },
      { type: 'response.text.delta', output_index: 0, delta: '' },
      { type: 'response.text.delta', output_index: 0, delta: 'lo' },
      completed(),
    ]);
    const model = new SpekoLLM({
      speko,
      routing: { mode: 'auto', objective: 'latency' },
      temperature: 0.4,
      tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
    });

    const response = await model.chat({ chatCtx: makeCtx([{ role: 'user', content: 'hi' }]) }).collect();

    expect(response.text).toBe('Hello');
    // Disjoint lines: 7 uncached + 2 cached prompt tokens, 3 output tokens.
    expect(response.usage).toMatchObject({ promptTokens: 9, completionTokens: 3, promptCachedTokens: 2, totalTokens: 12 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: [{ type: 'message', role: 'user', content: text('hi') }],
      max_output_tokens: 1024,
      routing: { mode: 'auto', objective: 'latency' },
      temperature: 0.4,
      tools: [{ name: 'lookup', description: 'Look up', parameters: { type: 'object' } }],
    });
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('counts cache writes in the prompt and reasoning in the completion', async () => {
    const { speko } = fakeSpeko([
      { type: 'response.text.delta', output_index: 0, delta: 'ok' },
      completed({
        input_tokens: 1,
        cached_input_tokens: 2,
        cache_write_5m_tokens: 3,
        cache_write_1h_tokens: 4,
        output_tokens: 5,
        reasoning_tokens: 6,
      } as never),
    ]);
    const response = await new SpekoLLM({ speko }).chat({ chatCtx: makeCtx([{ role: 'user', content: 'hi' }]) }).collect();
    expect(response.usage).toMatchObject({ promptTokens: 10, promptCachedTokens: 2, completionTokens: 11, totalTokens: 21 });
  });

  it("offers no tools when LiveKit asks for toolChoice 'none'", async () => {
    const { speko, calls } = fakeSpeko([{ type: 'response.text.delta', output_index: 0, delta: 'ok' }, completed()]);
    await new SpekoLLM({ speko, tools: [{ name: 'lookup' }] })
      .chat({ chatCtx: makeCtx([{ role: 'user', content: 'hi' }]), toolChoice: 'none' })
      .collect();
    expect('tools' in calls[0]!).toBe(false);
  });

  /** A Speko whose stream yields `events` and then fails with `error`, recording each call. */
  function failingSpeko(events: CompleteStreamEvent[], error: Error) {
    const calls: CompleteParams[] = [];
    const speko = {
      async *completeStream(params: CompleteParams): AsyncIterableIterator<CompleteStreamEvent> {
        calls.push(params);
        for (const event of events) yield event;
        throw error;
      },
    } as unknown as Speko;
    return { speko, calls };
  }

  async function runFailing(speko: Speko, maxRetry: number) {
    const model = new SpekoLLM({ speko });
    const errors: { retryable: boolean }[] = [];
    model.on('error', (e) => errors.push(e.error as unknown as { retryable: boolean }));
    let response: Awaited<ReturnType<llm.LLMStream['collect']>> | undefined;
    try {
      response = await model
        .chat({
          chatCtx: makeCtx([{ role: 'user', content: 'book it' }]),
          connOptions: { maxRetry, retryIntervalMs: 0, timeoutMs: 1000 },
        })
        .collect();
    } catch {
      // The reader may also see the failure.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { errors, response };
  }

  const truncated = () => new SpekoApiError('stream ended early', 200, 'STREAM_TRUNCATED');

  it('hands LiveKit no tool call from a stream cut before response.completed, and retries under the same key', async () => {
    const { speko, calls } = failingSpeko(
      [
        {
          type: 'response.item.completed',
          output_index: 0,
          item: { type: 'function_call', call_id: 'c1', name: 'book', arguments: '{}' },
        },
      ],
      truncated(),
    );
    const { errors, response } = await runFailing(speko, 1);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.idempotencyKey).toBe(calls[1]!.idempotencyKey);
    expect(response?.toolCalls ?? []).toEqual([]);
    // LiveKit's LLM reports the retried attempt too; the last report is the final one.
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  it('does not retry once text reached LiveKit', async () => {
    const { speko, calls } = failingSpeko([{ type: 'response.text.delta', output_index: 0, delta: 'Sure, ' }], truncated());
    const { errors } = await runFailing(speko, 2);
    expect(calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.retryable).toBe(false);
  });

  it('treats an SDK deadline (AbortError without a barge-in) as a failure, not an abort', async () => {
    const aborted: SpekoLLMGenerationInfo[] = [];
    const { speko } = failingSpeko([], new DOMException('timed out', 'AbortError'));
    const model = new SpekoLLM({ speko, onGenerationAborted: (info) => aborted.push(info) });
    const errors: unknown[] = [];
    model.on('error', (e: { error: unknown }) => errors.push(e.error));
    try {
      await model
        .chat({
          chatCtx: makeCtx([{ role: 'user', content: 'hi' }]),
          connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 1000 },
        })
        .collect();
    } catch {
      // ignore
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(aborted).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(APITimeoutError);
  });

  it('sends maxTokens as max_output_tokens and omits unset routing, tools and temperature', async () => {
    const { speko, calls } = fakeSpeko([{ type: 'response.text.delta', output_index: 0, delta: 'ok' }, completed()]);
    await new SpekoLLM({ speko, maxTokens: 200 })
      .chat({ chatCtx: makeCtx([{ role: 'user', content: 'hi' }]) })
      .collect();
    expect(calls[0]!.max_output_tokens).toBe(200);
    expect('routing' in calls[0]!).toBe(false);
    expect('tools' in calls[0]!).toBe(false);
    expect('temperature' in calls[0]!).toBe(false);
  });

  it('queues a function call when the router completes the call item', async () => {
    const { speko } = fakeSpeko([
      { type: 'response.item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'book' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"at":' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"3pm"}' },
      {
        type: 'response.item.completed',
        output_index: 0,
        item: { type: 'function_call', call_id: 'call_1', name: 'book', arguments: '{"at":"3pm"}' },
      },
      { type: 'response.completed', stop_reason: 'tool_call', usage: {} },
    ]);

    const response = await new SpekoLLM({ speko })
      .chat({ chatCtx: makeCtx([{ role: 'user', content: 'book 3pm' }]) })
      .collect();

    expect(response.text).toBe('');
    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]).toMatchObject({ callId: 'call_1', name: 'book', args: '{"at":"3pm"}' });
  });

  it('rejects a maxTokens that is not a positive whole number', () => {
    const { speko } = fakeSpeko([]);
    for (const maxTokens of [0, -1, 1.5]) {
      expect(() => new SpekoLLM({ speko, maxTokens })).toThrow(/maxTokens/);
    }
  });

  it('invokes onGenerationStarted and onGenerationAborted with increasing epochs for aborted runs', async () => {
    const started: SpekoLLMGenerationInfo[] = [];
    const aborted: SpekoLLMGenerationInfo[] = [];
    const speko = {
      async *completeStream(params: CompleteParams): AsyncIterableIterator<CompleteStreamEvent> {
        const signal = params.signal;
        await new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          });
        });
      },
    } as unknown as Speko;
    const model = new SpekoLLM({
      speko,
      onGenerationStarted: (info) => started.push(info),
      onGenerationAborted: (info) => aborted.push(info),
    });

    for (let i = 0; i < 2; i += 1) {
      const stream = model.chat({ chatCtx: makeCtx([{ role: 'user', content: `hi ${i}` }]) });
      stream.close();
      await stream.collect();
      await vi.waitFor(() => expect(aborted).toHaveLength(i + 1));
    }

    expect(started.map((info) => info.epoch)).toEqual([1, 2]);
    expect(aborted.map((info) => info.epoch)).toEqual([1, 2]);
    expect(aborted.every((info) => Number.isFinite(info.at))).toBe(true);
  });

  it('does not invoke onGenerationAborted for completed runs', async () => {
    const aborted: SpekoLLMGenerationInfo[] = [];
    const { speko } = fakeSpeko([{ type: 'response.text.delta', output_index: 0, delta: 'ok' }, completed()]);
    const response = await new SpekoLLM({ speko, onGenerationAborted: (info) => aborted.push(info) })
      .chat({ chatCtx: makeCtx([{ role: 'user', content: 'hi' }]) })
      .collect();
    expect(response.text).toBe('ok');
    expect(aborted).toEqual([]);
  });
});
