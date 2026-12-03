// The app a script builds or launches: apps/notes, whose scripts these are, or the app folder
// `STATEWALKER_APP_ROOT` names. apps/assistant runs these same scripts on its own folder
// (statewalker/statewalker-root#269) until a template app holds them (statewalker-platform#68).
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

/** The app's folder. */
export const APP_ROOT = process.env.STATEWALKER_APP_ROOT
  ? resolve(process.env.STATEWALKER_APP_ROOT)
  : resolve(import.meta.dirname, "..");

/** The app as its messages name it: its folder from the repository root (`apps/notes`). */
export const APP_NAME = relative(resolve(import.meta.dirname, "..", "..", ".."), APP_ROOT);

/** The app's package name (`@statewalker/notes.app`). */
export const APP_PACKAGE = JSON.parse(readFileSync(resolve(APP_ROOT, "package.json"), "utf8")).name;
