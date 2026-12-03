import { defineConfig } from "vitest/config";

// `source` first: workspace packages (the kernel, the core fragments) are tested from their
// sources, unbuilt. The browser tests read the built app (`dist/`).
const conditions = ["source", "import", "module", "default"];

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // The browser tests start a server and Chromium once per file.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: { LANG: "en_US.UTF-8", LANGUAGE: "en", LC_ALL: "en_US.UTF-8" },
  },
  resolve: { conditions },
  ssr: { resolve: { conditions, externalConditions: conditions } },
});
