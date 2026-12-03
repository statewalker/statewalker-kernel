// The archive a boot installs again for a recorded fragment (statewalker/statewalker-root#262): the
// one the profile keeps only when an upgrade or a rollback left it; otherwise the catalog's, so an
// update of the app that brings a fragment's new version reaches the user.
import { describe, expect, it } from "vitest";
import { reinstallFromProfile } from "../src/archive-choice.js";

const record = (version: string, upgrade?: boolean) => ({
  version,
  archive: `sha256:${version}`,
  enabled: true,
  ...(upgrade
    ? { upgrade: { from: { version: "0.1.0", archive: "sha256:0.1.0" }, migrations: [] } }
    : {}),
});

describe("reinstallFromProfile", () => {
  it("takes the catalog's archive when the record has its version", () => {
    expect(reinstallFromProfile(record("0.1.0"), "0.1.0", [])).toBe(false);
  });
  it("takes the profile's archive after an upgrade, or for a version the catalog offers as one", () => {
    expect(reinstallFromProfile(record("0.2.0", true), "0.1.0", [])).toBe(true);
    expect(reinstallFromProfile(record("0.2.0"), "0.1.0", ["0.2.0", "0.3.0"])).toBe(true);
  });
  it("takes the catalog's archive when the app ships a new version of the fragment itself", () => {
    expect(reinstallFromProfile(record("0.1.0"), "0.2.0", [])).toBe(false);
  });
  it("takes the catalog's archive for a fragment never recorded", () => {
    expect(reinstallFromProfile(undefined, "0.1.0", [])).toBe(false);
  });
});
