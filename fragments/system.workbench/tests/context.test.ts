// `system.workbench/get-context` (statewalker-root#271): the read tool an agent calls to see the
// workbench. It lists only the open views something describes (the `describe` option: system.agents'
// `agent-context` point), and reads them only when called.
import { describe, expect, it } from "vitest";
import { ext, fragment, platform } from "./helpers.js";

const NOTES = "org.example.notes";
const notes = () =>
  fragment(NOTES, [
    ext("views", { id: "notes", title: "Notes" }),
    ext("views", { id: "outline", title: "Outline", zone: "left" }),
    ext("views", { id: "secret", title: "Secret" }),
  ]);

describe("get-context", () => {
  it("is a read tool for agents on the bus, taking no input", async () => {
    const { bus } = await platform([notes()]);
    const entry = bus.get("system.workbench/get-context");
    expect(entry?.exposures).toEqual({ agent: { action: "read" } });
  });

  it("lists the open views their fragments describe, nothing else", async () => {
    const asked: string[] = [];
    const { bus, workbench } = await platform(
      [notes()],
      {},
      {
        describe: async (view) => {
          asked.push(view);
          if (view === `${NOTES}/notes`)
            return {
              description: "The note being edited",
              state: { note: "n1", selection: "abc" },
            };
          if (view === `${NOTES}/outline`) return { description: "Headings" };
          return undefined;
        },
      },
    );
    workbench.open(`${NOTES}/outline`);
    workbench.open(`${NOTES}/secret`);
    workbench.open(`${NOTES}/notes`);
    expect(asked).toEqual([]); // nothing is read until an agent asks
    await expect(bus.call("system.workbench/get-context", {})).resolves.toEqual({
      views: [
        {
          view: `${NOTES}/notes`,
          title: "Notes",
          zone: "center",
          active: true,
          description: "The note being edited",
          state: { note: "n1", selection: "abc" },
        },
        {
          view: `${NOTES}/outline`,
          title: "Outline",
          zone: "left",
          active: false,
          description: "Headings",
        },
      ],
    });
    expect(asked.sort()).toEqual([`${NOTES}/notes`, `${NOTES}/outline`, `${NOTES}/secret`]);
  });

  it("leaves out views that are not open", async () => {
    const { bus } = await platform(
      [notes()],
      {},
      {
        describe: async () => ({ description: "Anything" }),
      },
    );
    await expect(bus.call("system.workbench/get-context", {})).resolves.toEqual({ views: [] });
  });

  it("lists nothing without a describer (system.agents absent or disabled)", async () => {
    const { bus, workbench } = await platform([notes()]);
    workbench.open(`${NOTES}/notes`);
    await expect(bus.call("system.workbench/get-context", {})).resolves.toEqual({ views: [] });
  });

  it("leaves out a view whose description fails", async () => {
    const { bus, workbench } = await platform(
      [notes()],
      {},
      {
        describe: async (view) => {
          if (view === `${NOTES}/notes`) throw new Error("gone");
          return { description: "Headings" };
        },
      },
    );
    workbench.open(`${NOTES}/notes`);
    workbench.open(`${NOTES}/outline`);
    const context = await bus.call<{ views: { view: string }[] }>(
      "system.workbench/get-context",
      {},
    );
    expect(context.views.map((v) => v.view)).toEqual([`${NOTES}/outline`]);
  });
});
