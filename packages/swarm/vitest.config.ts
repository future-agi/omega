import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["../core/vitest.setup.ts"],
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
