// Seam 2: where a sandbox's iframe is served. A new random origin per sandbox, never the shell's.
import { describe, expect, it } from "vitest";
import { sandboxOrigin } from "../src/origin.js";

describe("a sandbox's origin", () => {
  it("is a random subdomain of localhost when the shell runs on the loopback", () => {
    for (const shell of [
      "http://127.0.0.1:4180/",
      "http://localhost:4180/app/",
      "http://[::1]:4180/",
    ]) {
      const { id, origin } = sandboxOrigin(new URL(shell));
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(origin).toBe(`http://sbx-${id}.localhost:4180`);
    }
  });

  it("is new for every sandbox", () => {
    const shell = new URL("http://127.0.0.1:4180/");
    const origins = new Set(Array.from({ length: 50 }, () => sandboxOrigin(shell).origin));
    expect(origins.size).toBe(50);
  });

  it("follows a configured template, the id in place of {id}", () => {
    const { id, origin } = sandboxOrigin(
      new URL("https://app.example.org/"),
      "https://{id}.sandbox.example-usercontent.org",
    );
    expect(origin).toBe(`https://${id}.sandbox.example-usercontent.org`);
  });

  it("refuses to run elsewhere without a template, and refuses a template giving the shell's origin", () => {
    expect(() => sandboxOrigin(new URL("https://app.example.org/"))).toThrow(/sandbox origin/);
    expect(() =>
      sandboxOrigin(new URL("https://app.example.org/"), "https://app.example.org"),
    ).toThrow();
    expect(() =>
      sandboxOrigin(new URL("https://app.example.org/"), "https://static.example.org/{id}"),
    ).toThrow();
  });
});
