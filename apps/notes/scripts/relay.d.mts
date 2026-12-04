/** The relay to the app's open pages on the server launches (relay.mjs). */
export const RELAY_TIMEOUT: number;
/** How often the relay pings each page. */
export const PING_EVERY: number;
/** How long a page may go unheard before it is dropped. */
export const STALE_AFTER: number;

export interface Relay {
  /** `GET /_launch/endpoints`: the page's event stream. */
  stream(): Response;
  /** `POST /_launch/endpoints/<id>/received`: a page received a ping or a request. */
  received(id: string): Response;
  /** `POST /_launch/endpoints/<id>`: a page's answer. */
  answer(id: string, request: Request): Promise<Response>;
  /** A request for the shell, answered by an open page. */
  relay(request: Request): Promise<Response>;
  /** Every stream ended, every waiting request answered 503. */
  close(): void;
}

export function createRelay(options?: {
  timeout?: number;
  pingEvery?: number;
  staleAfter?: number;
}): Relay;
