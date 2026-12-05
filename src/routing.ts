import type { Routing } from '@spekoai/sdk';

export type { Routing };

/**
 * Validate the language at construction time, so a missing one throws when
 * the adapter is created rather than deep inside the first call.
 */
export function validateLanguage(language: string): void {
  if (!language || typeof language !== 'string') {
    throw new Error('SpekoAdapter: language is required (a BCP-47 tag such as "en" or "es-MX")');
  }
}

/**
 * Refuse a supplied routing object the router would not read as meant: an
 * unknown `mode` would otherwise go out as an automatic route, and an explicit
 * route needs a model. Omitting routing altogether stays the documented default.
 */
export function validateRouting(routing: Routing | undefined, who: string): void {
  if (routing === undefined) return;
  const mode = (routing as { mode?: unknown }).mode;
  if (mode !== 'auto' && mode !== 'explicit') {
    throw new Error(`${who}: routing.mode must be 'auto' or 'explicit', got ${JSON.stringify(mode)}`);
  }
  const model = (routing as { model?: unknown }).model;
  if (mode === 'explicit' && (typeof model !== 'string' || model === '')) {
    throw new Error(`${who}: explicit routing needs a model`);
  }
}

/**
 * The fields of the chosen routing arm only. The router refuses cross-arm
 * fields (an objective on explicit routing, a provider on auto routing), so a
 * loosely built object must not reach the wire as is.
 */
export function routingWire(routing: Routing): Record<string, unknown> {
  if (routing.mode === 'explicit') {
    return {
      mode: 'explicit',
      ...(routing.provider !== undefined && { provider: routing.provider }),
      model: routing.model,
    };
  }
  return {
    mode: 'auto',
    ...(routing.objective !== undefined && { objective: routing.objective }),
    ...(routing.allow_providers !== undefined && { allow_providers: routing.allow_providers }),
    ...(routing.deny_providers !== undefined && { deny_providers: routing.deny_providers }),
  };
}
