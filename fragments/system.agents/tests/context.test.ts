// What views tell an agent about themselves (statewalker-root#271): the `agent-context` point.
// system.agents describes a view only when asked (`describeView`, behind
// `system.workbench/get-context`), and only through the view's own fragment's description.
import { describe, expect, it } from "vitest";
import type { AgentModel, ModelRequest } from "../src/index.js";
import { fragment, platform } from "./helpers.js";

const TODOS = "org.example.todos";
const OTHER = "org.example.other";

function todosFragment() {
  let reads = 0;
  return {
    reads: () => reads,
    archive: fragment(TODOS, [
      {
        point: "agent-context",
        data: { view: `${TODOS}/todos`, description: "The todo list" },
        reference: { module: "./index.js", export: "todosContext" },
      },
      { point: "agent-context", data: { view: `${TODOS}/stats` } },
    ]),
    handlers: {
      [TODOS]: {
        todosContext: () => {
          reads++;
          return { items: ["milk"], selected: "milk" };
        },
      },
    },
  };
}

describe("describing a view", () => {
  it("gives the view's description and the state its fragment's code reports", async () => {
    const todos = todosFragment();
    const { describeView } = await platform([todos.archive], todos.handlers);
    await expect(describeView(`${TODOS}/todos`)).resolves.toEqual({
      description: "The todo list",
      state: { items: ["milk"], selected: "milk" },
    });
    // Data alone: the description, no code run.
    await expect(describeView(`${TODOS}/stats`)).resolves.toEqual({});
  });

  it("gives nothing for a view no contribution describes", async () => {
    const todos = todosFragment();
    const { describeView } = await platform([todos.archive], todos.handlers);
    await expect(describeView(`${TODOS}/hidden`)).resolves.toBeUndefined();
  });

  it("ignores a description of another fragment's view", async () => {
    const { describeView } = await platform([
      fragment(OTHER, [
        { point: "agent-context", data: { view: `${TODOS}/todos`, description: "Spoofed" } },
      ]),
    ]);
    await expect(describeView(`${TODOS}/todos`)).resolves.toBeUndefined();
  });

  it("runs no view code and sends nothing to the model unless asked", async () => {
    const todos = todosFragment();
    const requests: ModelRequest[] = [];
    const model: AgentModel = {
      id: "recording",
      async next(request) {
        requests.push(request);
        return { text: "ok" };
      },
    };
    const { agents } = await platform([todos.archive], todos.handlers, { model });
    await agents.start().send("what am I looking at?");
    expect(todos.reads()).toBe(0);
    expect(JSON.stringify(requests)).not.toContain("milk");
    expect(JSON.stringify(requests)).not.toContain("The todo list");
  });

  it("gives nothing once system.agents is disabled, or the view's fragment is", async () => {
    const todos = todosFragment();
    const { describeView, kernel } = await platform([todos.archive], todos.handlers);
    await kernel.disable(TODOS);
    await expect(describeView(`${TODOS}/todos`)).resolves.toBeUndefined();
    await kernel.enable(TODOS);
    await kernel.disable("system.agents");
    await expect(describeView(`${TODOS}/todos`)).resolves.toBeUndefined();
  });
});
