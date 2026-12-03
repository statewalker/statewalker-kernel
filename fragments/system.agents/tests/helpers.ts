import { createKernel, type ExtensionReference } from "@statewalker/kernel.core";
import { Slots } from "@statewalker/shared-slots";
import { createSystemA2ui } from "@statewalker/system.a2ui";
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
import {
  type AgentEvent,
  type AgentModel,
  type AgentSession,
  createSystemAgents,
  type Requests,
  SYSTEM_AGENTS_ID,
  systemAgentsArchive,
} from "../src/index.js";

const SCHEMA = "https://example.org/schemas/fragment.v1.schema.json";
const ASPECT_SCHEMA = "https://example.org/schemas/fragment-aspect.v1.schema.json";

export interface Contribution {
  readonly point: string;
  readonly data: Record<string, unknown>;
  readonly reference?: ExtensionReference;
}

/** A fragment's archive: its manifest and a client aspect with these extensions. */
export function fragment(id: string, extensions: Contribution[] = []): Record<string, string> {
  return fragmentWith(id, { client: extensions });
}

/** A fragment's archive with the aspects given (`client`, `agent`), each with its extensions. */
export function fragmentWith(
  id: string,
  aspects: { readonly client?: Contribution[]; readonly agent?: Contribution[] },
): Record<string, string> {
  const files: Record<string, string> = {
    "fragment.jsonc": `${JSON.stringify({
      $schema: SCHEMA,
      id,
      version: "1.0.0",
      engines: { platform: "^1.0.0" },
      aspects: Object.fromEntries(Object.keys(aspects).map((a) => [a, {}])),
    })}\n`,
  };
  for (const [aspect, extensions] of Object.entries(aspects)) {
    files[`fragment.${aspect}.jsonc`] =
      `${JSON.stringify({ $schema: ASPECT_SCHEMA, extensions })}\n`;
  }
  return files;
}

/** A command `<id>` taking any object, its handler the module export of the same name. */
export function command(id: string, action: "read" | "write" | "admin" | undefined): Contribution {
  return {
    point: "commands",
    data: {
      operation: {
        operationId: id,
        summary: `The ${id} command`,
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
      },
      ...(action ? { exposures: { agent: { action } } } : {}),
    },
    reference: { module: "./commands.js", export: id },
  };
}

export type Handlers = Record<string, Record<string, (...args: never[]) => unknown>>;

interface Raised {
  readonly request: number;
  readonly id: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly resolve: (answer: { action?: string }) => void;
}

/** The workbench's dialogs or notifications, as a test sees them: raised, answered, dismissed. */
export function fakeRequests(): Requests & { readonly raised: Raised[]; open(): Raised[] } {
  const raised: Raised[] = [];
  const settled = new Set<number>();
  let next = 1;
  return {
    raised,
    open: () => raised.filter((r) => !settled.has(r.request)),
    show(id, params = {}) {
      const request = next++;
      return new Promise((resolve) => {
        raised.push({ request, id, params, resolve });
      });
    },
    pending: () => raised.filter((r) => !settled.has(r.request)),
    answer(request, answer) {
      const found = raised.find((r) => r.request === request);
      if (!found || settled.has(request)) return;
      settled.add(request);
      found.resolve(answer);
    },
  };
}

/**
 * The real kernel with system.commands, system.security (attended) and system.agents as core
 * fragments, the given fragments installed, enabled and active, approvals raised on fake requests.
 */
export async function platform(
  archives: Record<string, string>[],
  handlers: Handlers = {},
  options: { model?: AgentModel; surfaces?: boolean } = {},
) {
  const slots = new Slots();
  const security = createSystemSecurity({ slots, attended: true });
  const commands = createSystemCommands({ gate: security.gate });
  const dialogs = fakeRequests();
  const notifications = fakeRequests();
  // system.a2ui's model, where ask-user places its surfaces (its basic catalog: no kernel needed).
  const a2ui = options.surfaces === false ? undefined : createSystemA2ui({}).a2ui;
  const agents = createSystemAgents({
    commands: commands.bus,
    security,
    slots,
    dialogs,
    notifications,
    ...(a2ui ? { surfaces: a2ui } : {}),
    ...(options.model ? { model: options.model } : {}),
  });
  const errors: unknown[] = [];
  const kernel = createKernel({
    platform: { version: "1.0.0", bindings: [] },
    slots,
    core: [systemCommandsArchive, systemSecurityArchive, systemAgentsArchive],
    onError: (_id, _aspect, error) => errors.push(error),
    resolvers: {
      module: (ref, { contributor }) =>
        contributor.id === SYSTEM_AGENTS_ID
          ? (agents.module as unknown as Record<string, unknown>)[ref.export ?? "default"]
          : handlers[contributor.id]?.[ref.export ?? "default"],
    },
    activators: {
      client: (f, context) =>
        f.id === SYSTEM_COMMANDS_ID
          ? commands.activate(context)
          : f.id === SYSTEM_SECURITY_ID
            ? security.activate(context)
            : f.id === SYSTEM_AGENTS_ID
              ? agents.activate(context)
              : undefined,
      agent: (f, context) =>
        f.id === SYSTEM_AGENTS_ID ? agents.activateAgent(context) : undefined,
    },
  });
  await kernel.start();
  const installed = await kernel.install(archives);
  for (const f of installed) await kernel.enable(f.id);
  await kernel.activate("client");
  await kernel.activate("agent");
  return {
    kernel,
    slots,
    bus: commands.bus,
    security,
    agents: agents.agents,
    describeView: agents.describeView,
    a2ui,
    dialogs,
    notifications,
    errors,
  };
}

/** Wait until `check` holds (polled), or fail after a while. */
export async function until(check: () => boolean, what = "the condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The events of a session of these types. */
export function eventsOf<T extends AgentEvent["type"]>(
  session: AgentSession,
  type: T,
): Extract<AgentEvent, { type: T }>[] {
  return session.events().filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
}

/** The last assistant text of a session. */
export function lastReply(session: AgentSession): string | undefined {
  return eventsOf(session, "assistant").at(-1)?.text;
}
