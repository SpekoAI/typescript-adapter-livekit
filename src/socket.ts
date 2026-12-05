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

/**
 * Refuse a router host or key the sockets must not use, before any socket
 * opens: the key rides the upgrade, so it must only go to an absolute
 * http(s) router host, and only an `sk_speko_` key is a router key (the same
 * checks the SDK makes for its own calls).
 */
export function validateRouterTarget(routerUrl: string, apiKey: string, who: string): void {
  let url: URL;
  try {
    url = new URL(routerUrl);
  } catch {
    throw new Error(`${who}: routerUrl must be an absolute http(s) URL, got ${JSON.stringify(routerUrl)}`);
  }
  // The parser promotes a path segment to the host when the authority is
  // empty ("https:///relay"), so the raw string must carry one too.
  // Backslashes, whitespace and control characters are separators or are
  // dropped by the parser, so they could also hide an empty authority.
  const authority = /^https?:\/\/[^/?#]/i.test(routerUrl) && !/[\\\s\x00-\x1f\x7f]/.test(routerUrl);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.hostname === '' || !authority) {
    throw new Error(`${who}: routerUrl must be an absolute http(s) URL, got ${JSON.stringify(routerUrl)}`);
  }
  if (typeof apiKey !== 'string' || !apiKey.startsWith('sk_speko_')) {
    throw new Error(`${who}: apiKey must be a Speko API key (sk_speko_...)`);
  }
}

/** The router's WebSocket URL for `path`, built from the parsed http(s) host. */
export function routerWsUrl(routerUrl: string, path: string): string {
  const url = new URL(routerUrl);
  const scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = url.pathname.replace(/\/+$/, '');
  return `${scheme}//${url.host}${base}${path}`;
}
