// What a session asks a model, and the fake model every host runs by default (no account, no
// network): a script of its own, documented in the README ("The fake model").
import type { ActionKind } from "@statewalker/system.security";
import type { AgentPlugin } from "./plugins.js";

/** A tool as the model sees it: the harness tool's provider-safe name, its schema and labels. */
export interface ModelTool {
  /** The tool's identity, `<fragment-id>/<command-id>`. */
  readonly id: string;
  /** Its provider-safe name: what the model calls it by. */
  readonly name: string;
  readonly description: string;
  readonly action: ActionKind;
  /** The input's JSON Schema, closed throughout (the harness tool document's). */
  readonly inputSchema: unknown;
}

/** A tool call the model asks for. */
export interface ModelToolCall {
  readonly id: string;
  /** The tool's provider-safe name, as the model gave it (perhaps not a tool at all). */
  readonly name: string;
  readonly input: unknown;
}

/** The conversation, in the provider-neutral form a session keeps. */
export type ModelMessage =
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content?: string;
      readonly toolCalls?: readonly ModelToolCall[];
    }
  | {
      readonly role: "tool";
      readonly callId: string;
      readonly name: string;
      /** The result as JSON, or the error's message when `isError`. */
      readonly content: string;
      readonly isError?: boolean;
    };

/** One step of the model: text for the user, or tool calls (then the session asks again). */
export interface ModelStep {
  readonly text?: string;
  readonly toolCalls?: readonly ModelToolCall[];
}

export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelTool[];
  /** The agent plugins of the fragments there: their instructions, skills and agents. */
  readonly plugins?: readonly AgentPlugin[];
  readonly signal?: AbortSignal;
}

/** A model a session runs its turns on. */
export interface AgentModel {
  readonly id: string;
  next(request: ModelRequest): Promise<ModelStep>;
}

const CALL = /^call\s+(\S+)(?:\s+([\s\S]*))?$/;

/**
 * The fake model: deterministic, for demos and tests.
 *
 * - `call <tool> [<json>]` calls `<tool>` (its identity or its name) with the JSON input (`{}` by
 *   default). A tool it was not offered is called under the name given, so the session refuses it.
 * - After a tool's result: `<tool identity>: <result JSON>`, or `<tool> failed: <message>`.
 * - `tools`: the identities of the tools offered.
 * - `plugins`: the identities of the agent plugins given, or `none`.
 * - Anything else: `You said: <text>`.
 */
export function createFakeModel(): AgentModel {
  let calls = 0;
  return {
    id: "fake",
    async next({ messages, tools, plugins = [] }) {
      const last = messages.at(-1);
      const idOf = (name: string) => tools.find((t) => t.name === name)?.id ?? name;
      if (last?.role === "tool") {
        return {
          text: last.isError
            ? `${idOf(last.name)} failed: ${last.content}`
            : `${idOf(last.name)}: ${last.content}`,
        };
      }
      const text = last?.role === "user" ? last.content.trim() : "";
      if (text === "tools") return { text: `Tools: ${tools.map((t) => t.id).join(", ")}` };
      if (text === "plugins")
        return { text: `Plugins: ${plugins.map((p) => p.id).join(", ") || "none"}` };
      const call = CALL.exec(text);
      if (!call) return { text: `You said: ${text}` };
      const named = call[1] as string;
      const tool = tools.find((t) => t.id === named || t.name === named);
      let input: unknown = {};
      if (call[2]?.trim()) {
        try {
          input = JSON.parse(call[2]);
        } catch {
          return { text: `The input of ${named} is not JSON: ${call[2].trim()}` };
        }
      }
      calls += 1;
      return { toolCalls: [{ id: `fake-${calls}`, name: tool?.name ?? named, input }] };
    },
  };
}

export interface ProxyModelOptions {
  /** The model proxy's endpoint: it takes a `ModelRequest`'s messages and tools, answers a step. */
  readonly url: string;
  /** How to reach it (the host's: a server half's `fetch`); the global `fetch` by default. */
  readonly fetch?: (request: Request) => Promise<Response>;
  /** The model's id in the session; `proxy` by default. */
  readonly id?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` as a model step, or undefined when it is not one. */
function stepOf(value: unknown): ModelStep | undefined {
  if (!isRecord(value)) return undefined;
  const { text, toolCalls } = value;
  if (text !== undefined && typeof text !== "string") return undefined;
  if (toolCalls !== undefined) {
    if (!Array.isArray(toolCalls)) return undefined;
    for (const call of toolCalls)
      if (!isRecord(call) || typeof call.id !== "string" || typeof call.name !== "string")
        return undefined;
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(toolCalls !== undefined
      ? {
          toolCalls: (toolCalls as Record<string, unknown>[]).map((call) => ({
            id: call.id as string,
            name: call.name as string,
            input: call.input ?? {},
          })),
        }
      : {}),
  };
}

/**
 * A model behind a model proxy (statewalker-root#272): each step is posted, as JSON
 * `{ messages, tools }`, to the proxy, which calls the provider with the user's key and answers
 * `{ text?, toolCalls? }`. The model carries no credential (no header, no cookies): the key stays
 * on the proxy's side, so the session, its tools and its events never hold it.
 */
export function createProxyModel(options: ProxyModelOptions): AgentModel {
  const call = options.fetch ?? ((request: Request) => fetch(request));
  return {
    id: options.id ?? "proxy",
    async next({ messages, tools, signal }) {
      const response = await call(
        new Request(options.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages, tools }),
          credentials: "omit",
          ...(signal ? { signal } : {}),
        }),
      );
      const body: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const error = isRecord(body) && typeof body.error === "string" ? body.error : undefined;
        throw new Error(`the model proxy: ${error ?? `answered ${response.status}`}`);
      }
      const step = stepOf(body);
      if (!step) throw new Error("the model proxy's answer is not a model step");
      return step;
    },
  };
}
