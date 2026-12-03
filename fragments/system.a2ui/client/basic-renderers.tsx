import { type ReactNode, useId } from "react";
import type { RenderProps } from "../src/index.js";
import { A2uiNode, type Registry } from "./renderer.js";

const kids = (children: unknown): ReactNode =>
  Array.isArray(children)
    ? children.map((c, i) => (
        <A2uiNode key={(c as { instanceId?: string })?.instanceId ?? i} node={c} />
      ))
    : null;

const text = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);

/** TextField: a labelled input whose text is written back to the path `value` is bound to. */
function TextField({ props, write }: RenderProps<Record<string, unknown>, never>) {
  const id = useId();
  const variant = props.variant;
  const common = {
    id,
    className: "a2ui-input rounded-md border px-2 py-1",
    value: text(props.value),
    placeholder: text(props.placeholder),
  };
  return (
    <div className="a2ui-field flex flex-col gap-1">
      <label htmlFor={id} className="text-sm">
        {text(props.label)}
      </label>
      {variant === "longText" ? (
        <textarea {...common} onChange={(e) => write?.("value", e.target.value)} />
      ) : (
        <input
          {...common}
          type={variant === "obscured" ? "password" : variant === "number" ? "number" : "text"}
          onChange={(e) => write?.("value", e.target.value)}
        />
      )}
    </div>
  );
}

/** CheckBox: a labelled checkbox whose state is written back to the path `value` is bound to. */
function CheckBox({ props, write }: RenderProps<Record<string, unknown>, never>) {
  return (
    <label className="a2ui-checkbox flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        checked={props.value === true}
        onChange={(e) => write?.("value", e.target.checked)}
      />
      {text(props.label)}
    </label>
  );
}

/**
 * The basic A2UI components the platform renders (`BASIC_COMPONENTS`), as plain React with
 * shadcn-like utility classes. Text is always text: no markup is ever interpreted.
 */
export const basicRenderers: Registry = {
  Text: ({ props }) => (
    <span className={`a2ui-text ${typeof props.variant === "string" ? props.variant : ""}`}>
      {String(props.text ?? "")}
    </span>
  ),
  Column: ({ props }) => (
    <div className="a2ui-column flex flex-col gap-2">{kids(props.children)}</div>
  ),
  Row: ({ props }) => <div className="a2ui-row flex flex-row gap-2">{kids(props.children)}</div>,
  Card: ({ props }) => (
    <div className="a2ui-card rounded-md border p-3">
      <A2uiNode node={props.child} />
    </div>
  ),
  Button: ({ props }) => (
    <button
      type="button"
      className="rounded-md border px-3 py-1"
      onClick={() => void (typeof props.action === "function" ? props.action() : undefined)}
    >
      <A2uiNode node={props.child} />
    </button>
  ),
  TextField,
  CheckBox,
};
