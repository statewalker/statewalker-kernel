// The sandbox's side of the broker: requests over the MessagePort, replies matched by id. It runs
// inside the sandbox, so it holds no authority of its own: everything it asks, the broker checks.
import {
  BrokerError,
  type BrokerReply,
  type FileListEntry,
  type ProxiedRequest,
  type ProxiedResponse,
} from "./protocol.js";

export interface BrokerClient {
  call(command: string, input?: unknown): Promise<unknown>;
  listFiles(path: string): Promise<FileListEntry[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  fetch(url: string, init?: Omit<ProxiedRequest, "url">): Promise<ProxiedResponse>;
  close(): void;
}

export function connectBroker(port: MessagePort): BrokerClient {
  let next = 1;
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  const onMessage = (event: MessageEvent) => {
    const reply = event.data as BrokerReply;
    const pending = waiting.get(reply?.id);
    if (!pending) return;
    waiting.delete(reply.id);
    if ("error" in reply) pending.reject(new BrokerError(reply.error));
    else pending.resolve(reply.value);
  };
  port.addEventListener("message", onMessage);
  port.start();

  function request<T>(message: Record<string, unknown>, transfer: Transferable[] = []) {
    const id = next++;
    return new Promise<T>((resolve, reject) => {
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      port.postMessage({ ...message, id }, transfer);
    });
  }

  return {
    call: (command, input) => request({ op: "call", command, input }),
    listFiles: (path) => request({ op: "files.list", path }),
    readFile: (path) => request({ op: "files.read", path }),
    writeFile: (path, text) => request({ op: "files.write", path, text }),
    fetch: (url, init = {}) => request({ op: "fetch", url, ...init }, init.body ? [init.body] : []),
    close() {
      port.removeEventListener("message", onMessage);
      for (const pending of waiting.values())
        pending.reject(new BrokerError({ code: "closed", message: "the broker is gone" }));
      waiting.clear();
    },
  };
}
