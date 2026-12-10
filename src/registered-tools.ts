import { llm } from '@livekit/agents';
import type { Speko } from '@spekoai/sdk';

/** A worker-owned executor. Validate arguments and authorize side effects in this handler. */
export type RegisteredToolHandler = (
  args: Parameters<llm.FunctionTool['execute']>[0],
  context: llm.ToolOptions & { agentId: string; toolId: string },
) => Promise<unknown>;

/**
 * Load an agent's available registered definitions into LiveKit. Each handler
 * is bound to a name by the application. Only definitions with a handler are
 * exposed to the model. Pass the result as the LiveKit Agent's tools.
 */
export async function loadRegisteredTools(
  speko: Speko,
  agentId: string,
  handlers: ReadonlyMap<string, RegisteredToolHandler>,
  signal?: AbortSignal,
): Promise<llm.FunctionTool[]> {
  const registered = await speko.agents.tools.list(agentId, signal, { available: true });
  return registered.flatMap((definition) => {
    const handler = handlers.get(definition.name);
    if (!handler) return [];
    const parameters = definition.parameters;
    // JSON extensions named like Zod internals confuse LiveKit's schema discriminator.
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
        '_zod' in parameters || '_def' in parameters ||
        (parameters['type'] !== undefined && parameters['type'] !== 'object')) {
      console.warn('[Speko] Skipping unsupported registered tool schema', { agentId, toolId: definition.id });
      return [];
    }
    return [llm.tool({
      name: definition.name,
      description: definition.description,
      parameters: { ...parameters, type: 'object' } as llm.FunctionTool['parameters'],
      execute: (args, context) => handler(args, { ...context, agentId, toolId: definition.id }),
    // Raw JSON schemas have no static argument shape. LiveKit supplies JSON
    // object arguments and the worker handler validates its own schema.
    }) as unknown as llm.FunctionTool];
  });
}
