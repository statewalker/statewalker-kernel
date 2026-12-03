// Agent plugins carried by fragments (statewalker-root#271): a fragment's `fragment.agent.jsonc`
// contributes to system.agents' `agent-plugins` point, and the plugin is in every session while the
// fragment is there.
import { describe, expect, it } from "vitest";
import type { AgentModel, ModelRequest } from "../src/index.js";
import { fragmentWith, lastReply, platform } from "./helpers.js";

const PLANNER = "org.example.planner";
const plannerPlugin = {
  name: "planner",
  description: "Plans a day from the todo list",
  instructions: "Group the todos by place before answering.",
  skills: [
    {
      name: "weekly-review",
      description: "Review the week",
      instructions: "List what was done, then what is left.",
    },
  ],
  agents: [{ name: "organizer", description: "Sorts todos", instructions: "Sort them." }],
};
const planner = () =>
  fragmentWith(PLANNER, { agent: [{ point: "agent-plugins", data: plannerPlugin }] });

/** A model that records every request it gets, and answers with text. */
function recordingModel(): AgentModel & { readonly requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "recording",
    requests,
    async next(request) {
      requests.push(request);
      return { text: "ok" };
    },
  };
}

describe("agent plugins", () => {
  it("come from fragments' agent aspects, with their skills and agents", async () => {
    const { agents } = await platform([planner()]);
    const session = agents.start();
    expect(session.plugins()).toEqual([
      {
        id: `${PLANNER}/planner`,
        fragment: PLANNER,
        name: "planner",
        description: "Plans a day from the todo list",
        instructions: "Group the todos by place before answering.",
        skills: plannerPlugin.skills,
        agents: plannerPlugin.agents,
      },
    ]);
    expect(agents.plugins().map((p) => p.id)).toEqual([`${PLANNER}/planner`]);
  });

  it("are given to the model at each step", async () => {
    const model = recordingModel();
    const { agents } = await platform([planner()], {}, { model });
    const session = agents.start();
    await session.send("hello");
    expect(model.requests[0]?.plugins?.map((p) => p.id)).toEqual([`${PLANNER}/planner`]);
  });

  it("join a running session when their fragment is installed, and leave when it is removed", async () => {
    const { agents, kernel } = await platform([]);
    const session = agents.start();
    expect(session.plugins()).toEqual([]);
    await session.send("plugins");
    expect(lastReply(session)).toBe("Plugins: none");

    const [installed] = await kernel.install([planner()]);
    await kernel.enable(installed?.id as string);
    await kernel.activate("agent");
    expect(session.plugins().map((p) => p.id)).toEqual([`${PLANNER}/planner`]);
    await session.send("plugins");
    expect(lastReply(session)).toBe(`Plugins: ${PLANNER}/planner`);

    await kernel.remove(PLANNER);
    expect(session.plugins()).toEqual([]);
    await session.send("plugins");
    expect(lastReply(session)).toBe("Plugins: none");
  });

  it("leave with a disabled fragment and come back when it is enabled again", async () => {
    const { agents, kernel } = await platform([planner()]);
    await kernel.disable(PLANNER);
    expect(agents.plugins()).toEqual([]);
    await kernel.enable(PLANNER);
    expect(agents.plugins().map((p) => p.id)).toEqual([`${PLANNER}/planner`]);
  });

  it("are refused in a client aspect: the point is in the agent aspect", async () => {
    const { agents } = await platform([
      fragmentWith(PLANNER, { client: [{ point: "agent-plugins", data: plannerPlugin }] }),
    ]);
    expect(agents.plugins()).toEqual([]);
  });

  it("are refused when their data breaks the point's schema", async () => {
    const { agents } = await platform([
      fragmentWith(PLANNER, {
        agent: [
          { point: "agent-plugins", data: { name: "Bad Name" } },
          { point: "agent-plugins", data: { name: "skills", skills: [{ name: "x" }] } },
          { point: "agent-plugins", data: { name: "fine" } },
        ],
      }),
    ]);
    expect(agents.plugins().map((p) => p.id)).toEqual([`${PLANNER}/fine`]);
  });

  it("leave every session when system.agents is disabled", async () => {
    const { agents, kernel } = await platform([planner()]);
    expect(agents.available()).toBe(true);
    await kernel.disable("system.agents");
    expect(agents.available()).toBe(false);
    expect(agents.plugins()).toEqual([]);
    expect(() => agents.start()).toThrow(/not active/);
  });
});
