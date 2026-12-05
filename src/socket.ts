/** Router WebSocket plumbing shared by the streaming STT and TTS. */

/** Factory for a router socket. Overridable so tests can drive it without a network. */
export type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocket;

export const defaultCreateWebSocket: WebSocketFactory = (url, headers) =>
  // Node 22+ ships a global WHATWG `WebSocket`; the worker runs on Node 24. Using
  // it avoids adding a `ws` dependency to this published package. The options arg
  // (headers) is a Node extension to the WHATWG ctor signature.
  new WebSocket(url, { headers } as unknown as string[]);

/** WHATWG WebSocket.readyState OPEN. */
export const WS_OPEN = 1;

/**
 * WebSocket close codes that signal a PERMANENT failure: retrying can never
 * recover. 4401 = unauthorized (stale/revoked key), 4400 = invalid config,
 * 1008 = policy violation. Transient codes (1006 abnormal, 1011 server error)
 * are not here.
 */
export const PERMANENT_WS_CLOSE_CODES = new Set([4401, 4400, 1008]);

/** Best-effort unref so a pending timer never keeps the worker process alive. */
export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

/** The router's WebSocket URL for `path`, from its http(s) host. */
export function routerWsUrl(routerUrl: string, path: string): string {
  const trimmed = routerUrl.replace(/\/+$/, '');
  const ws = trimmed.replace(/^http(s?):\/\//, (_m, s: string) => `ws${s}://`);
  return `${ws}${path}`;
}
