import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The home-write guard fails a test that writes Omega's state under the HOME it started with (vitest.home-guard.ts).
    setupFiles: ["./vitest.setup.ts", "./vitest.home-guard.ts"]
  }
});
