import { defineConfig } from "vitest/config";
import { filesLeftOut } from "./e2e/known-failures.js";

// The browser suite as CI runs it: the tests e2e/known-failures.json names are left out. `pnpm test:e2e` still runs all of them.
export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: {
    setupFiles: ["../core/vitest.setup.ts", "./vitest.setup.ts", "./e2e/known-failures.setup.ts"],
    exclude: ["**/node_modules/**", ...filesLeftOut().map((file) => `**/${file}`)],
    hookTimeout: 60_000,
  },
});
