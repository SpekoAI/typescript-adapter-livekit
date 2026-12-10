import type { llm } from '@livekit/agents';
import type { Speko } from '@spekoai/sdk';
import { expect, it, vi } from 'vitest';
import { loadRegisteredTools, type RegisteredToolHandler } from './registered-tools.js';

it('binds registered definitions to the supplied worker handlers only', async () => {
  const parameters = { type: 'object', properties: { name: { type: 'string' } } };
  const list = vi.fn(async () => [
    { id: 't_bad', name: 'bad', description: 'Unsupported', parameters: { type: 'object', _zod: {} } },
    { id: 't1', name: 'hello', description: 'Say hello', parameters },
    { id: 't2', name: 'other', description: 'Unavailable to this worker', parameters },
  ]);
  const speko = { agents: { tools: { list } } } as unknown as Speko;
  const handler = vi.fn<RegisteredToolHandler>(async () => 'done');
  const abortSignal = new AbortController().signal;
  const tools = await loadRegisteredTools(speko, 'agent1', new Map([['hello', handler], ['bad', handler]]), abortSignal);
  expect(list).toHaveBeenCalledExactlyOnceWith('agent1', abortSignal, { available: true });
  expect(tools).toHaveLength(1);
  expect(tools[0]).toMatchObject({ name: 'hello', description: 'Say hello', parameters });
  const context = { ctx: {} as llm.ToolOptions['ctx'], toolCallId: 'call1', abortSignal };
  await expect(tools[0]!.execute({ name: 'world' }, context)).resolves.toBe('done');
  expect(handler).toHaveBeenCalledExactlyOnceWith(
    { name: 'world' }, { ...context, agentId: 'agent1', toolId: 't1' },
  );
});
