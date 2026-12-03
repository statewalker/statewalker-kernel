// apps/assistant runs apps/notes' build and launch scripts on its own folder (their
// STATEWALKER_APP_ROOT, ../../notes/scripts/app-root.mjs), until a template app holds them
// (statewalker/statewalker-platform#68). Imported first, so it is set before they load.
import { resolve } from "node:path";

process.env.STATEWALKER_APP_ROOT = resolve(import.meta.dirname, "..");
