// The guided tour (scripts/tour.mjs) end to end: it starts the built app on a fresh `node` host,
// walks every state and saves one screenshot each, with no page error. It runs here so the tour
// keeps working as the platform changes. The app is the built `dist/`.
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { STATES, tour } from "../scripts/tour.mjs";

const DIST = resolve(import.meta.dirname, "..", "dist");
const out = mkdtempSync(join(tmpdir(), "notes-tour-"));

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("the tour of apps/notes", () => {
  it("saves a screenshot of every state, with no page error", { timeout: 180_000 }, async () => {
    if (!existsSync(join(DIST, "index.html"))) {
      throw new Error(`no build at ${DIST}: run \`pnpm run build\` in apps/notes first`);
    }
    const { files, errors } = await tour({ out });
    expect(errors).toEqual([]);
    expect(files).toEqual(STATES.map(({ name }) => join(out, `${name}.png`)));
    for (const file of files) expect(statSync(file).size).toBeGreaterThan(0);
  });
});
