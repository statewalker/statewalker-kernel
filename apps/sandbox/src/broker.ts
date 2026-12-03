// The broker of one sandbox: system code in the shell, the only way the sandbox reaches the system
// (statewalker-root ADR 2026-11-19-code-kinds-and-trust). It answers the sandbox's requests on a
// MessagePort within the sandbox's grant: one folder of the workspace, selected commands, and
// proxied network to selected origins. The grant is empty by default and every change is
// published, for the user to see. Commands go through system.security as the sandbox's principal,
// with a capability naming only the granted commands; the broker keeps the capability, so the
// sandbox never holds a token.
//
// What a sandbox never gets, whatever its grant says: a system fragment's command (installing
// fragments, the vault, security itself), an operation the protocol does not list, a path outside
// its folder, an origin not granted, the shell's credentials (requests go without cookies and
// refuse redirects), a secret value.
import { isFragmentId, isSystemId } from "@statewalker/kernel.core";
import type { CommandBus } from "@statewalker/system.commands";
import type { SystemSecurity } from "@statewalker/system.security";
import { type FilesApi, readText, writeText } from "@statewalker/webrun-files";
import type { BrokerErrorData, BrokerReply, FileListEntry, ProxiedResponse } from "./protocol.js";

/** What a sandbox may reach. */
export interface SandboxGrant {
  /** The workspace folder the sandbox sees as its `/` (an absolute path); none: no files. */
  readonly folder?: string;
  /** The commands it may call, `<fragment-id>/<command-id>`, never a system fragment's. */
  readonly commands: readonly string[];
  /** The origins its requests are proxied to (`https://api.example.org`). */
  readonly network: readonly string[];
}

/** Nothing: every sandbox starts with it. */
export const EMPTY_GRANT: SandboxGrant = Object.freeze({
  commands: Object.freeze([]) as readonly string[],
  network: Object.freeze([]) as readonly string[],
});

/** A grant the broker refuses to give (a system command, a relative folder, a bad origin). */
export class SandboxGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxGrantError";
  }
}

export interface SandboxBrokerOptions {
  /** The sandbox's id: its principal is `{ kind: "sandbox", id }`. */
  readonly id: string;
  readonly security: Pick<SystemSecurity, "issue" | "revoke">;
  readonly bus: Pick<CommandBus, "call" | "get">;
  /** The workspace the granted folder is in. */
  readonly files: FilesApi;
  /** How proxied requests go out: the shell's `fetch` by default. */
  readonly fetch?: typeof fetch;
}

export interface SandboxBroker {
  readonly id: string;
  /** The current grant. */
  grant(): SandboxGrant;
  /** Replace the grant (throws `SandboxGrantError`, keeping the old one, if any part is refused). */
  setGrant(grant: SandboxGrant): void;
  /** Called with every new grant; returns the unsubscribe. */
  observe(listener: (grant: SandboxGrant) => void): () => void;
  /** Answer the sandbox's requests on `port`; returns the stop. */
  serve(port: MessagePort): () => void;
  /** Revoke the sandbox's capability and refuse every request from now on. */
  close(): void;
}

const COMMAND = /^([^/]+)\/([a-z][a-z0-9-]*)$/;

function checkGrant(grant: SandboxGrant): SandboxGrant {
  const commands = [...new Set(grant.commands ?? [])];
  for (const command of commands) {
    const match = typeof command === "string" ? COMMAND.exec(command) : null;
    if (!match || !isFragmentId(match[1] as string))
      throw new SandboxGrantError(`"${command}" is not a command id (<fragment-id>/<command-id>)`);
    if (isSystemId(match[1] as string))
      throw new SandboxGrantError(
        `"${command}" belongs to a system fragment: sandboxes are never granted system commands`,
      );
  }
  const network = [...new Set(grant.network ?? [])].map((entry) => {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new SandboxGrantError(`"${entry}" is not an origin`);
    }
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.origin !== entry.replace(/\/$/, "")
    )
      throw new SandboxGrantError(`"${entry}" is not an http(s) origin`);
    return url.origin;
  });
  let folder: string | undefined;
  if (grant.folder !== undefined && grant.folder !== "") {
    const segments = grant.folder.split("/");
    if (
      !grant.folder.startsWith("/") ||
      grant.folder.includes("\\") ||
      segments.some((s) => s === "." || s === "..")
    )
      throw new SandboxGrantError(`"${grant.folder}" is not an absolute folder path`);
    folder = `/${segments.filter(Boolean).join("/")}`;
  }
  return Object.freeze({
    ...(folder ? { folder } : {}),
    commands: Object.freeze(commands),
    network: Object.freeze(network),
  });
}

class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const forbidden = (message: string) => new Refusal("forbidden", message);
const badRequest = (message: string) => new Refusal("bad-request", message);

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw badRequest(`${name} must be a string`);
  return value;
}

export function createSandboxBroker({
  id,
  security,
  bus,
  files,
  fetch: send = (...args) => globalThis.fetch(...args),
}: SandboxBrokerOptions): SandboxBroker {
  const principal = { kind: "sandbox", id } as const;
  let grant = EMPTY_GRANT;
  let capability = security.issue(principal);
  let closed = false;
  const listeners = new Set<(grant: SandboxGrant) => void>();

  /** The workspace path of `path` inside the folder; refused outside it. */
  function inFolder(path: unknown): string {
    if (!grant.folder) throw forbidden("no folder is granted to this sandbox");
    const segments = text(path, "path").split(/[/\\]/).filter(Boolean);
    if (segments.some((s) => s === "." || s === ".."))
      throw forbidden(`"${path}" leaves the granted folder`);
    return [grant.folder, ...segments].join("/").replace(/^\/\//, "/");
  }

  async function call(command: unknown, input: unknown) {
    const id = text(command, "command");
    // Defense in depth: system.security's standing grants to sandboxes could name one.
    const owner = bus.get(id)?.fragment ?? id.split("/")[0] ?? "";
    if (isSystemId(owner)) throw forbidden(`${id}: sandboxes never call system commands`);
    try {
      return await bus.call(id, input, { caller: { capability } });
    } catch (error) {
      const e = error as { kind?: string; message?: string };
      throw new Refusal(e?.kind ?? "failed", e?.message ?? String(error));
    }
  }

  async function list(path: unknown): Promise<FileListEntry[]> {
    const dir = inFolder(path);
    const entries: FileListEntry[] = [];
    for await (const entry of files.list(dir)) entries.push({ name: entry.name, kind: entry.kind });
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async function read(path: unknown): Promise<string> {
    const file = inFolder(path);
    const stats = await files.stats(file);
    if (stats?.kind !== "file") throw new Refusal("not-found", `${String(path)}: no such file`);
    return readText(files, file);
  }

  async function proxy(request: Record<string, unknown>): Promise<ProxiedResponse> {
    let url: URL;
    try {
      url = new URL(text(request.url, "url"));
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw forbidden(`"${request.url}" is not a URL`);
    }
    if (!grant.network.includes(url.origin) || !/^https?:$/.test(url.protocol))
      throw forbidden(`${url.origin} is not granted to this sandbox`);
    const headers = request.headers ?? [];
    if (!Array.isArray(headers)) throw badRequest("headers must be a list of pairs");
    const body = request.body;
    if (body !== undefined && !(body instanceof ArrayBuffer))
      throw badRequest("body must be an ArrayBuffer");
    const response = await send(url.href, {
      method: request.method === undefined ? "GET" : text(request.method, "method"),
      headers: headers as [string, string][],
      ...(body ? { body } : {}),
      // Never the shell's cookies, and no redirect to an origin nobody granted.
      credentials: "omit",
      redirect: "error",
    });
    return {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
      body: await response.arrayBuffer(),
    };
  }

  const operations: Record<string, (request: Record<string, unknown>) => Promise<unknown>> = {
    call: (r) => call(r.command, r.input),
    "files.list": (r) => list(r.path),
    "files.read": (r) => read(r.path),
    "files.write": async (r) => {
      const file = inFolder(r.path);
      await writeText(files, file, text(r.text, "text"));
      return null;
    },
    fetch: (r) => proxy(r),
  };

  async function answer(request: Record<string, unknown>): Promise<unknown> {
    if (closed) throw forbidden("the sandbox is closed");
    const op = request.op;
    if (typeof op !== "string" || !Object.hasOwn(operations, op))
      throw new Refusal("unknown-operation", `the broker has no operation "${String(op)}"`);
    return (operations[op] as (r: Record<string, unknown>) => Promise<unknown>)(request);
  }

  return {
    id,
    grant: () => grant,
    setGrant(next) {
      if (closed) throw new SandboxGrantError("the sandbox is closed");
      const checked = checkGrant(next);
      const previous = capability;
      capability = security.issue(principal, {
        permissions: checked.commands.map((c) => `tools.use:${c}`),
      });
      security.revoke(previous);
      grant = checked;
      for (const listener of listeners) listener(grant);
    },
    observe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    serve(port) {
      const onMessage = async (event: MessageEvent) => {
        const request = event.data as Record<string, unknown> | null;
        const replyId = typeof request?.id === "number" ? request.id : -1;
        let reply: BrokerReply;
        try {
          if (!request || typeof request !== "object") throw badRequest("not a request");
          reply = { id: replyId, value: await answer(request) };
        } catch (error) {
          const data: BrokerErrorData =
            error instanceof Refusal
              ? { code: error.code, message: error.message }
              : { code: "failed", message: (error as Error)?.message ?? String(error) };
          reply = { id: replyId, error: data };
        }
        const transfer =
          "value" in reply && (reply.value as ProxiedResponse | null)?.body instanceof ArrayBuffer
            ? [(reply.value as ProxiedResponse).body]
            : [];
        port.postMessage(reply, transfer);
      };
      port.addEventListener("message", onMessage);
      port.start();
      return () => port.removeEventListener("message", onMessage);
    },
    close() {
      if (closed) return;
      closed = true;
      security.revoke(capability);
    },
  };
}
