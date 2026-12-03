// The shell's side of a sandbox's iframe: created on the sandbox's origin with the `sandbox`
// attribute (scripts, and the iframe's own origin, which is never the shell's; no popups, no top
// navigation, no forms, no modals), handed its two ports once it says it listens, and asked to run
// scripts. The broker serves one port; the other carries runs and their results.
import type { SandboxBroker } from "./broker.js";
import { BrokerError, CONNECT, READY, type RunResult } from "./protocol.js";

export interface SandboxFrame {
  readonly origin: string;
  readonly iframe: HTMLIFrameElement;
  /** Settles once the iframe has its ports. */
  readonly ready: Promise<void>;
  /** Run `code` (a Worker module) in the sandbox; its response. */
  run(code: string): Promise<RunResult>;
  close(): void;
}

export interface SandboxFrameOptions {
  /** The sandbox's origin, from `sandboxOrigin`. */
  readonly origin: string;
  readonly broker: SandboxBroker;
  /** Where the iframe goes. */
  readonly container: HTMLElement;
  /** The runtime page's path on the sandbox's origin. */
  readonly path?: string;
}

export function openSandboxFrame({
  origin,
  broker,
  container,
  path = "/sandbox/index.html",
}: SandboxFrameOptions): SandboxFrame {
  if (origin === location.origin) throw new Error("a sandbox never runs on the shell's origin");
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.title = "Sandbox";
  iframe.dataset.testid = "sandbox-frame";
  iframe.src = `${origin}${path}#parent=${encodeURIComponent(location.origin)}`;

  const broke = new MessageChannel();
  const control = new MessageChannel();
  const stopServing = broker.serve(broke.port1);
  let next = 1;
  const waiting = new Map<number, { resolve(v: RunResult): void; reject(e: unknown): void }>();
  control.port1.onmessage = (event: MessageEvent) => {
    const { id, value, error } = (event.data ?? {}) as {
      id?: number;
      value?: RunResult;
      error?: { code: string; message: string };
    };
    const pending = id === undefined ? undefined : waiting.get(id);
    if (!pending || id === undefined) return;
    waiting.delete(id);
    if (error) pending.reject(new BrokerError(error));
    else pending.resolve(value as RunResult);
  };

  let onReady: (event: MessageEvent) => void = () => {};
  const ready = new Promise<void>((resolve) => {
    onReady = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow || event.origin !== origin) return;
      if (event.data?.type !== READY) return;
      window.removeEventListener("message", onReady);
      iframe.contentWindow?.postMessage({ type: CONNECT }, origin, [broke.port2, control.port2]);
      resolve();
    };
    window.addEventListener("message", onReady);
  });
  container.append(iframe);

  return {
    origin,
    iframe,
    ready,
    async run(code) {
      await ready;
      const id = next++;
      return new Promise<RunResult>((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        control.port1.postMessage({ id, op: "run", code });
      });
    },
    close() {
      window.removeEventListener("message", onReady);
      stopServing();
      broker.close();
      broke.port1.close();
      control.port1.close();
      iframe.remove();
      for (const pending of waiting.values())
        pending.reject(new BrokerError({ code: "closed", message: "the sandbox is closed" }));
      waiting.clear();
    },
  };
}
