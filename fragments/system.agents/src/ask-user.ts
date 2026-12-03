// Humans are tools (ADR 2026-11-21-commands-exposures-and-agents, §6): `system.agents/ask-user`
// places an A2UI surface through system.a2ui, as the asking agent's surface (strictly validated
// against the catalog, its events run as the agent), and the user's answer is the tool's result.
// The surface is the agent's own, or a form generated from a question schema. While no view
// follows the questions, nobody can answer: the tool says "unavailable" at once.

/** The command's id in system.agents (`system.agents/ask-user`). */
export const ASK_USER_COMMAND = "ask-user";

/** The longest title, question and label ask-user takes, and how many fields and components. */
const MAX_TITLE = 200;
const MAX_QUESTION = 2_000;
const MAX_FIELDS = 20;
const MAX_COMPONENTS = 200;
const FIELD_NAME = "^[A-Za-z][A-Za-z0-9_]{0,63}$";

/** What ask-user takes: a question (with fields, or one text field), or an A2UI surface. */
export interface AskUserInput {
  readonly title?: string;
  readonly question?: string;
  readonly fields?: Readonly<Record<string, QuestionField>>;
  readonly surface?: {
    readonly components: readonly Record<string, unknown>[];
    readonly dataModel?: Record<string, unknown>;
  };
}

/** A field of a question schema: a text, a number or a yes/no. */
export interface QuestionField {
  readonly type?: "string" | "number" | "boolean";
  readonly label?: string;
  readonly default?: string | number | boolean;
}

/** The answer: the tool's result. */
export type AskUserResult =
  | {
      readonly status: "answered";
      /** The action that answered: `submit` on a generated form, the button's on the agent's own surface. */
      readonly action: string;
      readonly context?: unknown;
      /** The surface's data model when answered: the form's values, by field name. */
      readonly values: unknown;
    }
  | { readonly status: "dismissed" }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "refused"; readonly errors: readonly string[] };

export const askUserInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string", maxLength: MAX_TITLE, description: "The question's title." },
    question: {
      type: "string",
      maxLength: MAX_QUESTION,
      description:
        "The question, shown above the fields (one text field, `answer`, without fields).",
    },
    fields: {
      type: "object",
      description:
        "The form's fields by name: the answer's `values` has the user's input under each.",
      maxProperties: MAX_FIELDS,
      propertyNames: { pattern: FIELD_NAME },
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        properties: {
          type: { enum: ["string", "number", "boolean"] },
          label: { type: "string", maxLength: MAX_TITLE },
          default: { type: ["string", "number", "boolean"] },
        },
      },
    },
    surface: {
      type: "object",
      description:
        "An A2UI 1.0 surface of the platform's catalog: its components (one with id `root`) and data model. A Button's action answers the question.",
      additionalProperties: false,
      required: ["components"],
      properties: {
        components: {
          type: "array",
          minItems: 1,
          maxItems: MAX_COMPONENTS,
          items: {
            type: "object",
            required: ["id", "component"],
            properties: { id: { type: "string" }, component: { type: "string" } },
            additionalProperties: true,
          },
        },
        dataModel: { type: "object", additionalProperties: true },
      },
    },
  },
} as const;

export const askUserOutputSchema = {
  type: "object",
  required: ["status"],
  additionalProperties: false,
  properties: {
    status: { enum: ["answered", "dismissed", "unavailable", "refused"] },
    action: { type: "string" },
    context: {},
    values: {},
    reason: { type: "string" },
    errors: { type: "array", items: { type: "string" } },
  },
} as const;

/** system.a2ui's model, as far as ask-user places, reads and removes its surfaces. */
export interface QuestionSurfaces {
  readonly catalogId: string;
  process(
    messages: unknown,
    options: {
      readonly origin: "agent";
      readonly title?: string;
      readonly caller?: { readonly capability: string };
      readonly onAction?: (action: {
        readonly surfaceId: string;
        readonly name: string;
        readonly context: unknown;
      }) => void;
    },
  ): Promise<{ readonly errors: readonly unknown[] }>;
  surface(id: string): { readonly dataModel: { get(path: string): unknown } } | undefined;
  delete(id: string): void;
  onRemoved?(listener: (surfaceId: string) => void): () => void;
}

/** A question waiting for the user. */
export interface AgentQuestion {
  readonly id: string;
  /** The surface showing it, in system.a2ui. */
  readonly surfaceId: string;
  readonly title: string;
  /** The session that asks, when an agent session asks. */
  readonly session?: string;
}

/** What ask-user's handler gets beside its input (system.commands' `CommandContext`, in part). */
export interface AskContext {
  readonly caller?: { readonly kind: "user" } | { readonly capability: string };
  readonly signal?: AbortSignal;
}

const DEFAULT_TITLE = "An agent asks you";

/** The form a question schema stands for: its components, data model and number fields. */
function generatedForm(input: AskUserInput): {
  components: Record<string, unknown>[];
  dataModel: Record<string, unknown>;
  numbers: string[];
} {
  const fields: [string, QuestionField][] = input.fields
    ? Object.entries(input.fields)
    : [["answer", { type: "string", label: "Answer" }]];
  const components: Record<string, unknown>[] = [];
  const children: string[] = [];
  if (input.question) {
    children.push("question");
    components.push({ id: "question", component: "Text", text: input.question });
  }
  const dataModel: Record<string, unknown> = {};
  const numbers: string[] = [];
  for (const [name, field] of fields) {
    const id = `field_${name}`;
    const label = field.label ?? name;
    children.push(id);
    if (field.type === "boolean") {
      dataModel[name] = field.default === true;
      components.push({ id, component: "CheckBox", label, value: { "@path": `/${name}` } });
    } else {
      if (field.type === "number") numbers.push(name);
      dataModel[name] = field.default === undefined ? "" : String(field.default);
      components.push({
        id,
        component: "TextField",
        label,
        value: { "@path": `/${name}` },
        ...(field.type === "number" ? { variant: "number" } : {}),
      });
    }
  }
  children.push("submit");
  components.push(
    {
      id: "submit",
      component: "Button",
      child: "submit_label",
      action: { event: { name: "submit", context: {} } },
    },
    { id: "submit_label", component: "Text", text: "Submit" },
  );
  components.unshift({ id: "root", component: "Column", children });
  return { components, dataModel, numbers };
}

/** An error message of system.a2ui (web_core's `{ error: { message } }`), as text. */
function errorText(error: unknown): string {
  const message = (error as { error?: { message?: unknown } })?.error?.message;
  return typeof message === "string" ? message : JSON.stringify(error);
}

/** The questions waiting, the views following them, and ask-user's handler. */
export function createQuestions(options: {
  readonly surfaces?: QuestionSurfaces;
  /** The session holding this capability, which asks; told of its question. */
  readonly sessionOf: (
    capability: string,
  ) => { readonly id: string; asked(question: AgentQuestion): void } | undefined;
}) {
  const { surfaces } = options;
  const waiting = new Map<
    string,
    { question: AgentQuestion; settle(result: AskUserResult): void; withdraw(): void }
  >();
  const followers = new Set<(questions: readonly AgentQuestion[]) => void>();
  const list = () => [...waiting.values()].map((w) => w.question);
  const notify = () => {
    const current = list();
    for (const follower of [...followers]) follower(current);
  };
  const stopRemoved = surfaces?.onRemoved?.((surfaceId) => {
    for (const [id, w] of waiting) {
      if (w.question.surfaceId === surfaceId) {
        waiting.delete(id);
        w.settle({ status: "dismissed" });
        notify();
      }
    }
  });

  async function askUser(input: AskUserInput, context: AskContext = {}): Promise<AskUserResult> {
    if (!surfaces)
      return { status: "unavailable", reason: "nothing here renders surfaces: nobody can answer" };
    if (followers.size === 0)
      return { status: "unavailable", reason: "no view shows questions: nobody can answer" };
    if (!input.surface && input.question === undefined && input.fields === undefined)
      return { status: "refused", errors: ["ask-user needs a question, fields or a surface"] };
    if (input.surface && (input.question !== undefined || input.fields !== undefined))
      return { status: "refused", errors: ["ask-user takes a surface or a question, not both"] };
    const form = input.surface ? undefined : generatedForm(input);
    const id = crypto.randomUUID();
    const surfaceId = `ask-${id}`;
    const title = input.title ?? DEFAULT_TITLE;
    const capability =
      context.caller && "capability" in context.caller ? context.caller.capability : undefined;
    const session = capability ? options.sessionOf(capability) : undefined;
    const question: AgentQuestion = {
      id,
      surfaceId,
      title,
      ...(session ? { session: session.id } : {}),
    };
    const signal = context.signal;
    signal?.throwIfAborted();

    let settle!: (result: AskUserResult) => void;
    let fail!: (reason: unknown) => void;
    const answered = new Promise<AskUserResult>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const onAbort = () => {
      if (!waiting.delete(id)) return;
      surfaces.delete(surfaceId);
      notify();
      fail(signal?.reason);
    };
    const onAction = (action: { readonly name: string; readonly context: unknown }) => {
      const w = waiting.get(id);
      if (!w) return;
      const model = surfaces.surface(surfaceId)?.dataModel.get("/");
      const values: Record<string, unknown> | unknown =
        model && typeof model === "object" ? { ...(model as Record<string, unknown>) } : model;
      for (const name of form?.numbers ?? []) {
        const record = values as Record<string, unknown>;
        const text = String(record[name] ?? "").trim();
        record[name] = text === "" || !Number.isFinite(Number(text)) ? null : Number(text);
      }
      const hasContext =
        !form &&
        action.context !== undefined &&
        !(
          action.context &&
          typeof action.context === "object" &&
          Object.keys(action.context).length === 0
        );
      waiting.delete(id);
      surfaces.delete(surfaceId);
      notify();
      settle({
        status: "answered",
        action: action.name,
        ...(hasContext ? { context: action.context } : {}),
        values,
      });
    };
    waiting.set(id, {
      question,
      settle: (result) => settle(result),
      withdraw: () => surfaces.delete(surfaceId),
    });
    // Listen before placing: system.a2ui may wait (its catalog loading) while the call is aborted.
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const { errors } = await surfaces.process(
        {
          version: "1.0",
          createSurface: {
            surfaceId,
            catalogId: surfaces.catalogId,
            components: form?.components ?? input.surface?.components,
            dataModel: form?.dataModel ?? input.surface?.dataModel ?? {},
          },
        },
        { origin: "agent", title, ...(capability ? { caller: { capability } } : {}), onAction },
      );
      if (!waiting.has(id)) {
        // Settled while it was being placed (aborted, withdrawn): the surface placed since goes.
        surfaces.delete(surfaceId);
        return await answered;
      }
      if (errors.length > 0) {
        // Refused whole (system.a2ui keeps no part of it): the agent learns why, the user sees nothing.
        waiting.delete(id);
        surfaces.delete(surfaceId);
        return { status: "refused", errors: errors.map(errorText) };
      }
      notify();
      session?.asked(question);
      return await answered;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    askUser,
    questions: list,
    observe(listener: (questions: readonly AgentQuestion[]) => void): () => void {
      followers.add(listener);
      listener(list());
      return () => {
        followers.delete(listener);
      };
    },
    dismiss(id: string): void {
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      w.withdraw();
      notify();
      w.settle({ status: "dismissed" });
    },
    /** Withdraw every question (the fragment deactivates): each is told nobody can answer now. */
    withdrawAll(reason: string): void {
      const all = [...waiting.values()];
      waiting.clear();
      for (const w of all) {
        w.withdraw();
        w.settle({ status: "unavailable", reason });
      }
      if (all.length > 0) notify();
    },
    dispose(): void {
      stopRemoved?.();
    },
  };
}
