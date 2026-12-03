#!/usr/bin/env node
// Builds apps/assistant into dist/ with apps/notes' build (../../notes/scripts/build.mjs says what
// it writes): the shell, the shared modules, the app's fragment archives and CellB's router and
// shard worker for the launch configuration `browser`.
import "./app-root.mjs";

await import("../../notes/scripts/build.mjs");
