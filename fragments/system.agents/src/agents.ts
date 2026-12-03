// Agent sessions: the tools are the bus's `agent`-exposed commands (as harness tools), each turn
// runs on the session's model, and every tool call goes through system.security's gate with a
// capability issued to the session for that turn, under the user's Allow/Ask/Block policy.
import type { ActivationContext, Extension } from "@statewalker/kernel.core";
import type { Slots } from "@statewalker/shared-slots";
import {
  type CommandBus,
  CommandCallError,
  type CommandEntry,
  harnessTools,
  labelsOf,
  toolByName,
  toolPermission,
} from "@statewalker/system.commands";
import {
  type ActionKind,
  type ApprovalRequest,
  approvalsSlot,
  type SystemSecurity,
} from "@statewalker/system.security";
import { type Requests, showApprovals } from "./approvals.js";
import { AGENT_CONTEXT_POINT, AGENT_PLUGINS_POINT } from "./archive.js";
import {
  type AgentQuestion,
  type AskContext,
  type AskUserInput,
  type AskUserResult,
  createQuestions,
  type QuestionSurfaces,
} from "./ask-user.js";
import {
  type AgentModel,
  createFakeModel,
  type ModelMessage,
  type ModelTool,
  type ModelToolCall,
} from "./model.js";
import { type AgentPlugin, describeView, pluginOf, type ViewDescription } from "./plugins.js";

/** How a session chooses its tools: `default` offers every agent-exposed command, `read-only` the read ones. */
export type AgentMode = "default" | "read-only";

export const AGENT_MODES: readonly AgentMode[] = Object.freeze(["default", "read-only"]);

/** A tool a session offers its model. */
export type AgentTool = ModelTool;

/** What happens in a session, in order. */
export type AgentEvent =
  | { readonly type: "user"; readonly text: string }
  | { readonly type: "assistant"; readonly text: string }
  | {
      readonly type: "tool-call";
      readonly callId: string;
      /** The tool's identity, or the name the model gave when it is not a tool. */
      readonly tool: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      /** The call waits on the user's answer (system.security's approval `approval`). */
      readonly type: "approval";
      readonly callId: string;
      readonly tool: string;
      readonly approval: string;
    }
  | {
      readonly type: "tool-result";
      readonly callId: string;
      readonly tool: string;
      readonly output: unknown;
    }
  | {
      readonly type: "tool-error";
      readonly callId: string;
      readonly tool: string;
      /** `unknown-tool` (not offered), or the bus's error kind (`forbidden`, `invalid-input`, …). */
      readonly kind: string;
      readonly message: string;
    }
  | {
      /** The call (ask-user) waits on the user's answer to a question (`question`, its id). */
      readonly type: "question";
      readonly callId: string;
      readonly tool: string;
      readonly question: string;
      readonly title: string;
    }
  | { readonly type: "mode"; readonly mode: AgentMode }
  | { readonly type: "error"; readonly message: string };

/** One conversation with a model, its tools the agent-exposed commands. */
export interface AgentSession {
  readonly id: string;
  /** The model it runs on (`fake` by default). */
  readonly model: string;
  mode(): AgentMode;
  /** Switch the mode: the next model step sees the tools it offers. */
  setMode(mode: AgentMode): void;
  /** The tools offered now: the live agent-exposed commands the mode allows. */
  tools(): readonly AgentTool[];
  /** The agent plugins now: those of the fragments there, given to the model at each step. */
  plugins(): readonly AgentPlugin[];
  /** Every event so far. */
  events(): readonly AgentEvent[];
  /** Follow the events: called at once, then after each new one. Returns a disposer. */
  observe(listener: (events: readonly AgentEvent[]) => void): () => void;
  /** Whether a turn runs. */
  busy(): boolean;
  /**
   * Send the user's message: resolves once the turn ends (the model answered, perhaps after tool
   * calls and approvals). Rejects while another turn runs, or once the session is closed.
   */
  send(text: string): Promise<void>;
  /** Close it: its capability is revoked, so a call waiting on an approval is refused. */
  close(): void;
}

/** The sessions of system.agents. */
export interface Agents {
  readonly modes: readonly AgentMode[];
  /** Whether system.agents is active: sessions can start (false while it is disabled). */
  available(): boolean;
  /** The agent plugins of the fragments there (while the agent aspect is active). */
  plugins(): readonly AgentPlugin[];
  /** Start a session (on the model given, else the fragment's). Throws while inactive. */
  start(options?: { readonly model?: AgentModel; readonly mode?: AgentMode }): AgentSession;
  sessions(): readonly AgentSession[];
  session(id: string): AgentSession | undefined;
  /**
   * Follow the sessions: called at once, then whenever one starts or closes, the plugins change,
   * or system.agents becomes available or not.
   */
  observe(listener: (sessions: readonly AgentSession[]) => void): () => void;
  /** The questions (ask-user) waiting for the user, oldest first. */
  questions(): readonly AgentQuestion[];
  /**
   * Follow the questions, as a view showing them does: called at once, then whenever one is asked
   * or settled. While no view follows them, nobody can answer: ask-user answers "unavailable".
   */
  observeQuestions(listener: (questions: readonly AgentQuestion[]) => void): () => void;
  /** The user dismisses a question: the agent is told so, and its surface goes. */
  dismissQuestion(id: string): void;
}

/** The fragment's client module: the handlers of its commands (`./index.js` in its aspect). */
export interface AgentsModule {
  readonly askUser: (input: AskUserInput, context?: AskContext) => Promise<AskUserResult>;
}

export interface SystemAgentsOptions {
  readonly commands: CommandBus;
  /** system.security, held by the host: it issues each session its capabilities. */
  readonly security: Pick<SystemSecurity, "issue" | "revoke" | "answer">;
  /** The kernel's slot bus, where system.security publishes its approvals. */
  readonly slots: Slots;
  /** The model of new sessions; the fake model by default. */
  readonly model?: AgentModel;
  /** The workbench's dialogs and notifications: approvals are raised there, from any view. */
  readonly dialogs?: Requests;
  readonly notifications?: Requests;
  /** The locale of the tools' descriptions. */
  readonly locale?: string;
  /**
   * system.a2ui's model, where ask-user places its surfaces (as the asking agent's). Without it,
   * ask-user answers "unavailable".
   */
  readonly surfaces?: QuestionSurfaces;
}

/** How many model steps a turn may take before the session stops it. */
const MAX_STEPS = 8;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A session as system.agents holds it. */
type HeldSession = AgentSession & {
  dispose(): void;
  /** Whether it holds this capability now. */
  holds(capability: string): boolean;
  /** Its call waits on the user's answer to this question. */
  asked(question: AgentQuestion): void;
};

export function createSystemAgents(options: SystemAgentsOptions): {
  readonly agents: Agents;
  /** The fragment's client module: a host resolves system.agents' references (`./index.js`) to it. */
  readonly module: AgentsModule;
  /** The client aspect's activator body: sessions, approvals, the `agent-context` point. */
  activate(context: ActivationContext): () => void;
  /** The agent aspect's activator body: the `agent-plugins` point. */
  activateAgent(context: ActivationContext): () => void;
  /**
   * What `view` tells an agent about itself, from the `agent-context` point (undefined when
   * nothing describes it, or system.agents is inactive): what `system.workbench/get-context`
   * returns per view, read only when an agent asks.
   */
  describeView(view: string): Promise<ViewDescription | undefined>;
} {
  const { commands, security, slots } = options;
  const defaultModel = options.model ?? createFakeModel();
  const sessions = new Map<string, HeldSession>();
  const questions = createQuestions({
    ...(options.surfaces ? { surfaces: options.surfaces } : {}),
    sessionOf: (capability) => [...sessions.values()].find((s) => s.holds(capability)),
  });
  const listeners = new Set<(sessions: readonly AgentSession[]) => void>();
  let active = false;
  let plugins: readonly AgentPlugin[] = [];
  let contexts: readonly Extension[] = [];
  const notify = () => {
    const list = [...sessions.values()];
    for (const listener of listeners) listener(list);
  };

  const toolsOf = (all: readonly CommandEntry[], mode: AgentMode): AgentTool[] => {
    const byId = new Map(all.map((entry) => [entry.id, entry]));
    const out: AgentTool[] = [];
    for (const document of harnessTools(all, {
      ...(options.locale ? { locale: options.locale } : {}),
    })) {
      const meta = document["x-dev.cellb.harness"];
      const entry = byId.get(meta.id);
      if (!entry) continue;
      const action = meta.action as ActionKind;
      if (mode === "read-only" && action !== "read") continue;
      const post = Object.values(document.paths)[0]?.post;
      out.push({
        id: meta.id,
        name: meta.name,
        description: labelsOf(entry, options.locale).description,
        action,
        inputSchema: post?.requestBody.content["application/json"].schema ?? {},
      });
    }
    return out;
  };

  function createSession(model: AgentModel, initialMode: AgentMode): HeldSession {
    const id = crypto.randomUUID();
    const principal = { kind: "agent", id } as const;
    const events: AgentEvent[] = [];
    const watchers = new Set<(events: readonly AgentEvent[]) => void>();
    const messages: ModelMessage[] = [];
    let mode = initialMode;
    let running = false;
    let closed = false;
    /** The capability of the turn that runs, revoked when it ends or the session closes. */
    let capability: string | undefined;
    /** The tool call that runs, for the approval it may wait on. */
    let current: { callId: string; tool: string } | undefined;
    const controller = new AbortController();

    const emit = (event: AgentEvent) => {
      events.push(event);
      const snapshot = [...events];
      for (const watcher of watchers) watcher(snapshot);
    };
    // A call of this session waiting on the user: the session says so.
    const seen = new Set<string>();
    const stopApprovals = slots.observe(
      approvalsSlot,
      (approvals: ReadonlyMap<string, ApprovalRequest>) => {
        for (const request of approvals.values()) {
          if (request.principal.kind !== "agent" || request.principal.id !== id) continue;
          if (seen.has(request.id) || !current) continue;
          seen.add(request.id);
          emit({
            type: "approval",
            callId: current.callId,
            tool: current.tool,
            approval: request.id,
          });
        }
      },
    );

    async function callTool(
      call: ModelToolCall,
      offered: readonly AgentTool[],
    ): Promise<ModelMessage> {
      const tool = offered.find((t) => t.name === call.name);
      const entry = tool ? toolByName(commands.list(), call.name, "agent") : undefined;
      const label = entry?.id ?? call.name;
      emit({ type: "tool-call", callId: call.id, tool: label, name: call.name, input: call.input });
      if (!tool || !entry) {
        const message = `"${call.name}" is not a tool of this session`;
        emit({ type: "tool-error", callId: call.id, tool: label, kind: "unknown-tool", message });
        return { role: "tool", callId: call.id, name: call.name, content: message, isError: true };
      }
      current = { callId: call.id, tool: entry.id };
      try {
        const output = await commands.call(entry.id, call.input, {
          caller: { capability: capability as string },
          signal: controller.signal,
        });
        emit({ type: "tool-result", callId: call.id, tool: entry.id, output });
        return {
          role: "tool",
          callId: call.id,
          name: call.name,
          content: JSON.stringify(output ?? null),
        };
      } catch (error) {
        const kind = error instanceof CommandCallError ? error.kind : "handler-error";
        const message = errorText(error);
        emit({ type: "tool-error", callId: call.id, tool: entry.id, kind, message });
        return { role: "tool", callId: call.id, name: call.name, content: message, isError: true };
      } finally {
        current = undefined;
      }
    }

    async function turn(): Promise<void> {
      for (let step = 0; step < MAX_STEPS && !closed; step++) {
        const offered = session.tools();
        // The turn's capability: the tools offered at this step, nothing else (deny-by-default).
        if (capability) security.revoke(capability);
        capability = security.issue(principal, {
          permissions: offered.map((t) => toolPermission(t.id)),
        });
        const next = await model.next({
          messages,
          tools: offered,
          plugins,
          signal: controller.signal,
        });
        if (next.toolCalls?.length) {
          messages.push({
            role: "assistant",
            ...(next.text ? { content: next.text } : {}),
            toolCalls: next.toolCalls,
          });
          if (next.text) emit({ type: "assistant", text: next.text });
          for (const call of next.toolCalls) {
            if (closed) return;
            messages.push(await callTool(call, offered));
          }
          continue;
        }
        const text = next.text ?? "";
        messages.push({ role: "assistant", content: text });
        emit({ type: "assistant", text });
        return;
      }
      if (!closed)
        emit({ type: "error", message: `the turn stopped after ${MAX_STEPS} model steps` });
    }

    const session: HeldSession = {
      id,
      model: model.id,
      mode: () => mode,
      setMode(next) {
        if (!AGENT_MODES.includes(next))
          throw new Error(`unknown mode "${next}": ${AGENT_MODES.join(", ")}`);
        if (next === mode) return;
        mode = next;
        emit({ type: "mode", mode });
      },
      tools: () => toolsOf(commands.list(), mode),
      plugins: () => plugins,
      events: () => [...events],
      observe(listener) {
        watchers.add(listener);
        listener([...events]);
        return () => watchers.delete(listener);
      },
      busy: () => running,
      async send(text) {
        if (closed) throw new Error(`agent session ${id} is closed`);
        if (running) throw new Error(`agent session ${id} is already running a turn`);
        running = true;
        messages.push({ role: "user", content: text });
        emit({ type: "user", text });
        try {
          await turn();
        } catch (error) {
          if (!closed) emit({ type: "error", message: errorText(error) });
        } finally {
          if (capability) security.revoke(capability);
          capability = undefined;
          running = false;
          // A last change for observers following `busy()`.
          const snapshot = [...events];
          for (const watcher of watchers) watcher(snapshot);
        }
      },
      close() {
        if (closed) return;
        session.dispose();
        sessions.delete(id);
        notify();
      },
      holds: (held) => !closed && capability === held,
      asked(question) {
        if (!current) return;
        emit({
          type: "question",
          callId: current.callId,
          tool: current.tool,
          question: question.id,
          title: question.title,
        });
      },
      dispose() {
        if (closed) return;
        closed = true;
        controller.abort(new Error(`agent session ${id} is closed`));
        if (capability) security.revoke(capability);
        stopApprovals();
      },
    };
    return session;
  }

  const agents: Agents = {
    modes: AGENT_MODES,
    available: () => active,
    plugins: () => plugins,
    start(startOptions = {}) {
      if (!active) throw new Error("system.agents is not active: no agent session can start");
      const session = createSession(
        startOptions.model ?? defaultModel,
        startOptions.mode ?? "default",
      );
      sessions.set(session.id, session);
      notify();
      return session;
    },
    sessions: () => [...sessions.values()],
    session: (id) => sessions.get(id),
    observe(listener) {
      listeners.add(listener);
      listener([...sessions.values()]);
      return () => listeners.delete(listener);
    },
    questions: () => questions.questions(),
    observeQuestions: (listener) => questions.observe(listener),
    dismissQuestion: (id) => questions.dismiss(id),
  };

  return {
    agents,
    module: { askUser: (input, context) => questions.askUser(input, context) },
    describeView: async (view) => (active ? describeView(contexts, view) : undefined),
    activateAgent(context) {
      const stop = context.extensions.observe(AGENT_PLUGINS_POINT, (all) => {
        plugins = Object.freeze(all.map(pluginOf));
        notify();
      });
      return () => {
        stop();
        plugins = [];
        notify();
      };
    },
    activate(context) {
      active = true;
      const stopContexts = context.extensions.observe(AGENT_CONTEXT_POINT, (all) => {
        contexts = all;
      });
      const stopApprovals =
        options.dialogs || options.notifications
          ? showApprovals({
              slots,
              security,
              ...(options.dialogs ? { dialogs: options.dialogs } : {}),
              ...(options.notifications ? { notifications: options.notifications } : {}),
            })
          : () => {};
      notify();
      return () => {
        active = false;
        stopContexts();
        contexts = [];
        stopApprovals();
        for (const session of sessions.values()) session.dispose();
        sessions.clear();
        questions.withdrawAll("system.agents was deactivated");
        notify();
      };
    },
  };
}
