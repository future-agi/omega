import { configDefaults, defineConfig } from "vitest/config";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Quarantined: these files read material the public repository leaves out on purpose (the internal memory-eval
    // program under docs/programs/memory-eval/, which .gitignore and the repository-hygiene check keep private), so
    // they cannot pass in this tree. They stay in the repository and run where that material exists; tracked in
    // https://github.com/future-agi/omega/issues/253.
    exclude: [
      ...configDefaults.exclude,
      "src/memory-product-parity.test.ts",
      "src/memory-suite-health.test.ts",
      "src/summary-buffer-audit.test.ts"
    ],
    // The home-write guard fails a test that writes Omega's state under the HOME it started with (vitest.home-guard.ts).
    setupFiles: ["./vitest.setup.ts", "./vitest.home-guard.ts"]
  }
}));
