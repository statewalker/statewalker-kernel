// The fragment's own files. `fragment.jsonc` and `fragment.client.jsonc` at the package root are
// the same documents as written on disk (a test keeps them equal), so the folder is the fragment
// and the host gets its archive without reading files.
import type { FragmentFiles } from "@statewalker/kernel.core";
import { ASK_USER_COMMAND, askUserInputSchema, askUserOutputSchema } from "./ask-user.js";

/** The fragment's id (a core fragment: the reserved `system.` prefix; the one that can be disabled). */
export const SYSTEM_AGENTS_ID = "system.agents";

/** The short ids of the points system.agents opens. */
export const AGENT_PLUGINS_POINT = "agent-plugins";
export const TOOLS_POINT = "tools";
export const AGENT_CONTEXT_POINT = "agent-context";

/** The dialog and the notification an approval is raised with: `system.agents/<id>`. */
export const APPROVAL_DIALOG = "approval";
export const APPROVAL_NOTIFICATION = "approval-requested";

const KERNEL_SCHEMAS = "./node_modules/@statewalker/kernel.core/schemas";

const NAME = { type: "string", pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$" } as const;

/**
 * An agent plugin a fragment carries in its agent aspect (`fragment.agent.jsonc`), loaded while
 * the fragment is: instructions for every session, skills (instructions the model follows when a
 * task fits their description) and agents (roles with their own instructions and mode).
 */
export const agentPluginSchema = {
  type: "object",
  required: ["name"],
  additionalProperties: false,
  properties: {
    name: NAME,
    description: { type: "string" },
    instructions: { type: "string" },
    skills: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "instructions"],
        additionalProperties: false,
        properties: {
          name: NAME,
          description: { type: "string" },
          instructions: { type: "string" },
        },
      },
    },
    agents: {
      type: "array",
      items: {
        type: "object",
        required: ["name"],
        additionalProperties: false,
        properties: {
          name: NAME,
          description: { type: "string" },
          instructions: { type: "string" },
          mode: { enum: ["default", "read-only"] },
        },
      },
    },
  },
} as const;

/**
 * A tool beside the commands: reserved for agent plugins' own tools. The tools an agent gets are
 * the `agent`-exposed commands, under system.security's gate; a tool that is not a command needs
 * a gate of its own first, so contributions here are read by nobody yet.
 */
export const toolSchema = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string" },
    description: { type: "string" },
  },
} as const;

/**
 * What a view tells an agent about itself when the agent asks (`system.workbench/get-context`):
 * the view it describes (one of the contributor's own), a description; its reference, a client
 * module export called with `{ view }`, reports the view's state at that moment.
 */
export const agentContextSchema = {
  type: "object",
  required: ["view"],
  properties: {
    view: { type: "string" },
    description: { type: "string" },
  },
} as const;

export const fragmentManifest = {
  $schema: `${KERNEL_SCHEMAS}/fragment.v1.schema.json`,
  id: SYSTEM_AGENTS_ID,
  version: "0.1.0",
  name: "Agents",
  description:
    "Agent sessions using the agent-exposed commands as tools under the user's policy, their events and modes, approvals from any view, and ask-user: questions to the user as A2UI surfaces.",
  engines: { platform: "*" },
  aspects: { client: {}, agent: {} },
};

const allowDeny = [
  { id: "allow", label: "Allow", primary: true },
  { id: "deny", label: "Deny" },
];

export const clientAspect = {
  $schema: `${KERNEL_SCHEMAS}/fragment-aspect.v1.schema.json`,
  extensionPoints: {
    [AGENT_CONTEXT_POINT]: {
      description: "What views tell an agent about themselves, when it asks.",
      schema: agentContextSchema,
    },
  },
  extensions: [
    {
      point: "commands",
      data: {
        operation: {
          operationId: ASK_USER_COMMAND,
          summary: "Ask the user",
          // An agents' tool: the workbench's chrome (palette, menus, keys) never offers it.
          "x-chrome": false,
          description:
            "Ask the user a question, as a form generated from `question` and `fields`, or as an A2UI surface of your own (`surface`). The result is the answer: `answered` with the form's `values` (and the action), `dismissed`, `unavailable` when nobody can answer, or `refused` with the reasons the surface was not shown.",
          requestBody: { content: { "application/json": { schema: askUserInputSchema } } },
          responses: {
            "200": {
              description: "The user's answer",
              content: { "application/json": { schema: askUserOutputSchema } },
            },
          },
        },
        exposures: { agent: { action: "read" } },
      },
      reference: { module: "./index.js", export: "askUser" },
    },
    {
      point: "dialogs",
      data: {
        id: APPROVAL_DIALOG,
        title: "Allow {tool}?",
        message: "{principal} asks to run {tool} with {input}.",
        actions: allowDeny,
      },
    },
    {
      point: "notifications",
      data: {
        id: APPROVAL_NOTIFICATION,
        title: "An agent waits for your approval",
        message: "{principal} asks to run {tool}.",
        severity: "warning",
        actions: allowDeny,
      },
    },
  ],
};

/** The agent aspect: the points fragments' own agent aspects extend. */
export const agentAspect = {
  $schema: `${KERNEL_SCHEMAS}/fragment-aspect.v1.schema.json`,
  extensionPoints: {
    [AGENT_PLUGINS_POINT]: {
      description: "Agent plugins carried by fragments (skills, tools, agents).",
      schema: agentPluginSchema,
    },
    [TOOLS_POINT]: {
      description: "Agent plugins' own tools, beside the agent-exposed commands.",
      schema: toolSchema,
    },
  },
};

/** The fragment's archive, as the kernel takes it (`createKernel({ core: [...] })`). */
export const systemAgentsArchive: FragmentFiles = Object.freeze({
  "fragment.jsonc": `${JSON.stringify(fragmentManifest, null, 2)}\n`,
  "fragment.client.jsonc": `${JSON.stringify(clientAspect, null, 2)}\n`,
  "fragment.agent.jsonc": `${JSON.stringify(agentAspect, null, 2)}\n`,
});
