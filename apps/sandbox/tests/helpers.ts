// The real kernel with system.commands and system.security (the bus gated by it), a notebook
// fragment with two commands, a workspace in memory and a broker serving one end of a
// MessageChannel; the test holds the other end, as the sandbox's runtime does.
import { createKernel } from "@statewalker/kernel.core";
import { Slots } from "@statewalker/shared-slots";
import {
  createSystemCommands,
  SYSTEM_COMMANDS_ID,
  systemCommandsArchive,
} from "@statewalker/system.commands";
import {
  createSystemSecurity,
  SYSTEM_SECURITY_ID,
  systemSecurityArchive,
} from "@statewalker/system.security";
import { writeText } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createSandboxBroker } from "../src/broker.js";
import { connectBroker } from "../src/broker-client.js";

export const NOTEBOOK = "org.example.notebook";

const command = (id: string, action: "read" | "write") => ({
  point: "commands",
  data: {
    operation: {
      operationId: id,
      requestBody: { content: { "application/json": { schema: { type: "object" } } } },
    },
    exposures: { agent: { action } },
  },
  reference: { module: "./index.js", export: id },
});

/** A fragment's archive: a client aspect with these extensions. */
function fragment(id: string, extensions: unknown[]): Record<string, string> {
  return {
    "fragment.jsonc": JSON.stringify({
      $schema: "https://example.org/schemas/fragment.v1.schema.json",
      id,
      version: "1.0.0",
      engines: { platform: "^1.0.0" },
      aspects: { client: {} },
    }),
    "fragment.client.jsonc": JSON.stringify({
      $schema: "https://example.org/schemas/fragment-aspect.v1.schema.json",
      extensions,
    }),
  };
}

export interface Setup {
  readonly fetch?: typeof fetch;
}

export async function setup({ fetch }: Setup = {}) {
  const notes: string[] = ["first"];
  const handlers: Record<string, Record<string, unknown>> = {
    [NOTEBOOK]: {
      "list-notes": () => ({ notes: [...notes] }),
      "add-note": ({ text }: { text: string }) => {
        notes.push(text);
        return { count: notes.length };
      },
    },
  };
  const slots = new Slots();
  const security = createSystemSecurity({ slots });
  security.setPolicy({ actions: { read: "allow", write: "allow" } });
  const commands = createSystemCommands({ gate: security.gate });
  const kernel = createKernel({
    platform: { version: "1.0.0", bindings: [] },
    slots,
    core: [systemCommandsArchive, systemSecurityArchive],
    resolvers: {
      module: (ref, { contributor }) => handlers[contributor.id]?.[ref.export ?? "default"],
    },
    activators: {
      client: (f, context) =>
        f.id === SYSTEM_COMMANDS_ID
          ? commands.activate(context)
          : f.id === SYSTEM_SECURITY_ID
            ? security.activate(context)
            : undefined,
    },
  });
  await kernel.start();
  const archives = [
    fragment(NOTEBOOK, [command("list-notes", "read"), command("add-note", "write")]),
  ];
  for (const f of await kernel.install(archives)) await kernel.enable(f.id);
  await kernel.activate("client");

  const files = new MemFilesApi();
  await writeText(files, "/projects/demo/hello.txt", "hello from the folder");
  await writeText(files, "/private/diary.txt", "not for the sandbox");

  const broker = createSandboxBroker({
    id: "test-sandbox",
    security,
    bus: commands.bus,
    files,
    ...(fetch ? { fetch } : {}),
  });
  const channel = new MessageChannel();
  const stop = broker.serve(channel.port1);
  const client = connectBroker(channel.port2);
  return {
    broker,
    client,
    files,
    notes,
    security,
    bus: commands.bus,
    /** The raw port, as code in the sandbox that sends whatever it likes holds it. */
    port: channel.port2,
    close() {
      stop();
      client.close();
      channel.port1.close();
      channel.port2.close();
    },
  };
}
