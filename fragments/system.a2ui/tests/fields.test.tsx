// @vitest-environment jsdom
// The basic form fields (TextField, CheckBox): what the user types or ticks is written back to
// the path the surface bound the field's `value` to, so its sender reads the answer there.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { A2uiSurface, basicRenderers } from "../client/index.js";
import {
  BASIC_COMPONENTS,
  buildCatalog,
  createProcessor,
  PLATFORM_CATALOG_ID,
} from "../src/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function form() {
  const catalog = buildCatalog({
    catalogId: PLATFORM_CATALOG_ID,
    basic: BASIC_COMPONENTS,
    components: [],
  });
  const processor = createProcessor([catalog], () => {});
  const errors = processor.processMessagesWithErrors([
    {
      version: "1.0",
      createSurface: {
        surfaceId: "form",
        catalogId: PLATFORM_CATALOG_ID,
        components: [
          { id: "root", component: "Column", children: ["name", "agree"] },
          { id: "name", component: "TextField", label: "Name", value: { "@path": "/name" } },
          { id: "agree", component: "CheckBox", label: "Agree", value: { "@path": "/agree" } },
        ],
        dataModel: { name: "Ada", agree: false },
      },
    },
  ]);
  expect(errors).toEqual([]);
  const surface = processor.getSurface("form");
  if (!surface) throw new Error("no surface");
  return surface;
}

/** Set an input's value as the user's typing does, so React sees the change. */
function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the form fields", () => {
  it("render with their labels and bound values, and write the user's input back", async () => {
    const surface = form();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<A2uiSurface surface={surface} registry={basicRenderers} />));
    const name = host.querySelector('[data-a2ui="TextField"] input') as HTMLInputElement;
    const agree = host.querySelector('[data-a2ui="CheckBox"] input') as HTMLInputElement;
    expect(host.querySelector('[data-a2ui="TextField"] label')?.textContent).toContain("Name");
    expect(name.value).toBe("Ada");
    expect(agree.checked).toBe(false);
    await act(async () => type(name, "Grace"));
    await act(async () => agree.click());
    expect(surface.dataModel.get("/name")).toBe("Grace");
    expect(surface.dataModel.get("/agree")).toBe(true);
    // A value pushed by the sender shows in the field.
    await act(async () => surface.dataModel.set("/name", "Linus"));
    expect(name.value).toBe("Linus");
    root.unmount();
  });
});
