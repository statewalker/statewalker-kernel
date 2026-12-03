import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonc } from "@statewalker/kernel.core";
import { describe, expect, it } from "vitest";
import { clientAspect, fragmentManifest, systemAgentsArchive } from "../src/index.js";

const root = join(import.meta.dirname, "..");
const onDisk = (file: string) => parseJsonc(readFileSync(join(root, file), "utf8")).value;

describe("the fragment's files", () => {
  it("on disk are the archive's documents", () => {
    expect(onDisk("fragment.jsonc")).toEqual(fragmentManifest);
    expect(onDisk("fragment.client.jsonc")).toEqual(clientAspect);
    expect(JSON.parse(systemAgentsArchive["fragment.jsonc"] as string)).toEqual(fragmentManifest);
    expect(JSON.parse(systemAgentsArchive["fragment.client.jsonc"] as string)).toEqual(
      clientAspect,
    );
  });

  it("open the agent-plugins, tools and agent-context points", () => {
    expect(Object.keys(clientAspect.extensionPoints)).toEqual([
      "agent-plugins",
      "tools",
      "agent-context",
    ]);
  });
});
