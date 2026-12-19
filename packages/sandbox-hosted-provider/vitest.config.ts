import { defineConfig } from "vitest/config";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, defineConfig({
  test: {
    // Keyless: core's setup removes the Future AGI variables before any test file loads.
    setupFiles: ["../core/vitest.setup.ts"],
    // Live suites are `*.live.test.ts`; they skip themselves unless DAYTONA_API_KEY / E2B_API_KEY is set.
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000
  }
}));
