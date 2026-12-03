// Agent plugins carried by fragments, and what views tell an agent about themselves
// (statewalker-root#271). A plugin is data in its fragment's `fragment.agent.jsonc`, on
// system.agents' `agent-plugins` point: it is in every session while its fragment is resolved, and
// leaves with it. A view's `agent-context` contribution is read only when an agent asks
// (`system.workbench/get-context`), never pushed.
import type { Extension } from "@statewalker/kernel.core";
import type { AgentMode } from "./agents.js";

/** A skill a plugin teaches: instructions the model follows when the task fits its description. */
export interface AgentSkill {
  readonly name: string;
  readonly description?: string;
  readonly instructions: string;
}

/** An agent a plugin defines: a role with its own instructions and mode. */
export interface AgentDefinition {
  readonly name: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly mode?: AgentMode;
}

/** An agent plugin, as sessions and their model see it. */
export interface AgentPlugin {
  /** `<fragment-id>/<name>`. */
  readonly id: string;
  /** The fragment that carries it. */
  readonly fragment: string;
  readonly name: string;
  readonly description?: string;
  /** Instructions for every session while the plugin is there. */
  readonly instructions?: string;
  readonly skills: readonly AgentSkill[];
  readonly agents: readonly AgentDefinition[];
}

interface PluginData {
  readonly name: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly skills?: readonly AgentSkill[];
  readonly agents?: readonly AgentDefinition[];
}

/** The plugin an `agent-plugins` extension carries (its data is valid against the point's schema). */
export function pluginOf(extension: Extension): AgentPlugin {
  const data = extension.data as PluginData;
  return Object.freeze({
    id: `${extension.contributor}/${data.name}`,
    fragment: extension.contributor,
    name: data.name,
    ...(data.description !== undefined ? { description: data.description } : {}),
    ...(data.instructions !== undefined ? { instructions: data.instructions } : {}),
    skills: Object.freeze([...(data.skills ?? [])]),
    agents: Object.freeze([...(data.agents ?? [])]),
  });
}

/** What a view tells an agent about itself, when the agent asks. */
export interface ViewDescription {
  /** The contribution's text. */
  readonly description?: string;
  /** What the view's code reports now (its reference's result), when it has a reference. */
  readonly state?: unknown;
}

/** The fragment a view belongs to: its identity is `<fragment-id>/<view>`. */
function fragmentOfView(view: string): string {
  const slash = view.lastIndexOf("/");
  return slash < 0 ? "" : view.slice(0, slash);
}

/**
 * Describe `view` from the `agent-context` extensions: the first one of the view's own fragment
 * naming it (a fragment describes only its own views), its reference called with `{ view }`.
 * Undefined when nothing describes it.
 */
export async function describeView(
  extensions: readonly Extension[],
  view: string,
): Promise<ViewDescription | undefined> {
  const owner = fragmentOfView(view);
  const found = extensions.find(
    (e) => e.contributor === owner && (e.data as { view?: unknown }).view === view,
  );
  if (!found) return undefined;
  const { description } = found.data as { description?: string };
  const state = found.reference ? await found.reference.call({ view }) : undefined;
  return {
    ...(description !== undefined ? { description } : {}),
    ...(found.reference ? { state } : {}),
  };
}
