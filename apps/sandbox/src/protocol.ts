// What crosses the MessagePort between a sandbox's runtime and its broker. Every value is
// structured-cloneable; the broker trusts none of it.

/** A request from the sandbox: `id` is echoed in the reply. */
export type BrokerRequest =
  | { readonly id: number; readonly op: "call"; readonly command: string; readonly input?: unknown }
  | { readonly id: number; readonly op: "files.list"; readonly path: string }
  | { readonly id: number; readonly op: "files.read"; readonly path: string }
  | {
      readonly id: number;
      readonly op: "files.write";
      readonly path: string;
      readonly text: string;
    }
  | ({ readonly id: number; readonly op: "fetch" } & ProxiedRequest);

export interface ProxiedRequest {
  readonly url: string;
  readonly method?: string;
  readonly headers?: readonly (readonly [string, string])[];
  readonly body?: ArrayBuffer;
}

export interface ProxiedResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: ArrayBuffer;
}

export interface FileListEntry {
  readonly name: string;
  readonly kind: "file" | "directory";
}

/**
 * Why the broker refused or failed a request: `forbidden` (outside the grant), `unknown-operation`,
 * `bad-request` (a malformed request), `not-found`, or a command's own error kind.
 */
export interface BrokerErrorData {
  readonly code: string;
  readonly message: string;
}

export type BrokerReply =
  | { readonly id: number; readonly value: unknown }
  | { readonly id: number; readonly error: BrokerErrorData };

/** A refused or failed broker request, on the sandbox's side. */
export class BrokerError extends Error {
  readonly code: string;
  constructor({ code, message }: BrokerErrorData) {
    super(message);
    this.name = "BrokerError";
    this.code = code;
  }
}

/** The message the shell sends a sandbox's iframe its two ports with (the broker's, the runs'). */
export const CONNECT = "statewalker.sandbox/connect";
/** The message a sandbox's iframe tells its parent it is listening with. */
export const READY = "statewalker.sandbox/ready";

/** A run's answer: the Worker's response, its body as text (or JSON when it parses). */
export interface RunResult {
  readonly runtime: "cellb";
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: unknown;
}
