import { defineConfig } from "vitest/config";

/** Real-Copilot smoke runs (ADR 051, AT-16): slow, need a login, never in CI. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["scripts/*.smoke.ts"],
    testTimeout: 20 * 60_000,
    retry: 0,
    // One real pairing at a time.
    fileParallelism: false,
  },
});
