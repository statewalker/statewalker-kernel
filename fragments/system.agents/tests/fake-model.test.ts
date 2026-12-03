import { describe, expect, it } from "vitest";
import { createFakeModel, type ModelTool } from "../src/index.js";

const tool = (id: string, name: string): ModelTool => ({
  id,
  name,
  description: id,
  action: "read",
  inputSchema: { type: "object" },
});
const tools = [tool("org.example.todos/list-todos", "org_example_todos__list-todos")];

describe("the fake model", () => {
  const model = createFakeModel();

  it("calls a tool named by identity or by name, with the JSON input given", async () => {
    for (const named of ["org.example.todos/list-todos", "org_example_todos__list-todos"]) {
      const step = await model.next({
        messages: [{ role: "user", content: `call ${named} {"all":true}` }],
        tools,
      });
      expect(step.toolCalls).toEqual([
        { id: expect.any(String), name: "org_example_todos__list-todos", input: { all: true } },
      ]);
    }
  });

  it("calls a tool it was not offered under the name given, with an empty input by default", async () => {
    const step = await model.next({
      messages: [{ role: "user", content: "call org.example.todos/clear-todos" }],
      tools,
    });
    expect(step.toolCalls).toEqual([
      { id: expect.any(String), name: "org.example.todos/clear-todos", input: {} },
    ]);
  });

  it("reports a tool's result, or its failure, by the tool's identity", async () => {
    const call = { id: "c1", name: "org_example_todos__list-todos", input: {} };
    const ok = await model.next({
      messages: [
        { role: "user", content: "call org.example.todos/list-todos" },
        { role: "assistant", toolCalls: [call] },
        { role: "tool", callId: "c1", name: call.name, content: '{"items":[]}' },
      ],
      tools,
    });
    expect(ok).toEqual({ text: 'org.example.todos/list-todos: {"items":[]}' });
    const failed = await model.next({
      messages: [
        { role: "user", content: "call nope" },
        { role: "assistant", toolCalls: [{ id: "c2", name: "nope", input: {} }] },
        { role: "tool", callId: "c2", name: "nope", content: "no such tool", isError: true },
      ],
      tools,
    });
    expect(failed).toEqual({ text: "nope failed: no such tool" });
  });

  it("lists its tools, echoes anything else, and refuses input that is not JSON", async () => {
    const ask = (content: string) => model.next({ messages: [{ role: "user", content }], tools });
    expect(await ask("tools")).toEqual({ text: "Tools: org.example.todos/list-todos" });
    expect(await ask("hi")).toEqual({ text: "You said: hi" });
    expect(await ask("call org.example.todos/list-todos {nope")).toEqual({
      text: "The input of org.example.todos/list-todos is not JSON: {nope",
    });
  });
});
