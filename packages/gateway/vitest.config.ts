import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Core's setup: keyless env and the sign-in guard (no test may open a browser, read the Keychain or
    // start a real codex/claude).
    setupFiles: ["../core/vitest.setup.ts"],
    include: ["src/**/*.test.ts"]
  }
});
