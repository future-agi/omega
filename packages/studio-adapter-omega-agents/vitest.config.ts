import { defineConfig } from "vitest/config";

// Keyless and sign-in-free: core's setup removes the Future AGI variables and installs the sign-in guard
// before any test file loads (core's sign-in-guard.test.ts checks every vitest package does this).
export default defineConfig({
  test: { setupFiles: ["../core/vitest.setup.ts"] }
});
