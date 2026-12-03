// The sandbox's runtime: the page of the iframe on the sandbox's random origin
// (`sandbox/index.html`, under a Content-Security-Policy with `connect-src 'none'`, so the page
// reaches no network by itself). It waits for its parent, the shell, to hand it two ports: one to
// the broker, one for the shell's run requests. Each run evaluates the user's script as a Worker
// module in CellB, a runtime of its own in this realm, with one binding, `BROKER` (JS RPC:
// `call`, `listFiles`, `readFile`, `writeFile`), and the global `fetch` proxied by the broker.
// Nothing here holds authority: the user's script shares this realm and can reach everything in
// it, the ports included, so every check is the broker's.
import {
  createProjectRuntime,
  type SyncSqlDriver,
  WorkerEntrypoint,
  type WorkerModule,
} from "@statewalker/cellb";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { type BrokerClient, connectBroker } from "./broker-client.js";
import { CONNECT, READY, type RunResult } from "./protocol.js";
import { proxiedFetch } from "./proxied-fetch.js";

/** The `BROKER` binding's entrypoint: each method one broker request. */
function brokerEntrypoint(broker: BrokerClient) {
  return class Broker extends WorkerEntrypoint {
    call(command: string, input?: unknown) {
      return broker.call(command, input);
    }
    listFiles(path = "/") {
      return broker.listFiles(path);
    }
    readFile(path: string) {
      return broker.readFile(path);
    }
    async writeFile(path: string, text: string) {
      await broker.writeFile(path, text);
    }
  };
}

/** CellB's own database of the class migrations applied (`__cellb/migrations`). */
const MIGRATIONS_RECORD = "__cellb/migrations";

/** A database that answers every statement with no rows and keeps nothing. */
function emptyDatabase(): SyncSqlDriver {
  return {
    exec: () => ({ columnNames: [], rows: [], rowsWritten: 0 }),
    databaseSize: () => 0,
    takeDirtyPages: () => undefined,
    close: () => {},
    loadExtension: (name) => {
      throw new Error(`sandboxes load no SQLite extension (${name})`);
    },
  };
}

async function run(broker: BrokerClient, code: string): Promise<RunResult> {
  const files = new MemFilesApi();
  const host = {
    openSql: (cell: string) => {
      // CellB (from 0.21.0) opens its class-migrations record at each project start, migrations
      // or not: a sandbox's projects declare none, so it reads an empty database that keeps nothing.
      if (cell === MIGRATIONS_RECORD) return emptyDatabase();
      throw new Error("sandboxes have no Durable Object storage");
    },
    files,
  };
  const brokerProject = createProjectRuntime(
    { name: "broker", main: "broker.js", compatibility_date: "2025-01-01" },
    // An RPC-only entrypoint: CellB's type expects a `fetch` it never needs here.
    { default: brokerEntrypoint(broker) } as unknown as WorkerModule,
    host,
  );
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  let project: ReturnType<typeof createProjectRuntime> | undefined;
  try {
    const module = await import(/* @vite-ignore */ url);
    project = createProjectRuntime(
      {
        name: "sandbox",
        main: "script.js",
        compatibility_date: "2025-01-01",
        services: [{ binding: "BROKER", service: "broker" }],
      },
      module,
      { ...host, services: () => ({ kind: "runtime", runtime: brokerProject.runtime }) },
    );
    const response = await project.runtime.fetch(new Request("http://sandbox/"));
    const text = await response.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { runtime: "cellb", status: response.status, headers: [...response.headers], body };
  } finally {
    URL.revokeObjectURL(url);
    await project?.runtime.close();
    await brokerProject.runtime.close();
  }
}

function start() {
  const parentOrigin = new URLSearchParams(location.hash.slice(1)).get("parent");
  if (!parentOrigin || window.parent === window) return;
  const onConnect = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    if (event.data?.type !== CONNECT || event.ports.length !== 2) return;
    window.removeEventListener("message", onConnect);
    const [brokerPort, controlPort] = event.ports as [MessagePort, MessagePort];
    const broker = connectBroker(brokerPort);
    globalThis.fetch = proxiedFetch(broker);
    controlPort.onmessage = async (message: MessageEvent) => {
      const { id, op, code } = (message.data ?? {}) as { id?: number; op?: string; code?: string };
      if (op !== "run" || typeof code !== "string") return;
      try {
        controlPort.postMessage({ id, value: await run(broker, code) });
      } catch (error) {
        const e = error as { name?: string; message?: string; code?: string };
        controlPort.postMessage({
          id,
          error: { code: e?.code ?? e?.name ?? "Error", message: e?.message ?? String(error) },
        });
      }
    };
  };
  window.addEventListener("message", onConnect);
  window.parent.postMessage({ type: READY }, parentOrigin);
}

start();
