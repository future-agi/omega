import { defineConfig } from "vitest/config";
import { withWorkspaceDist } from "../../scripts/lib/vitest-workspace-deps.mjs";

export default withWorkspaceDist(import.meta.url, defineConfig({
  test: {
    // Keyless: core's setup removes the Future AGI variables before any test file loads, so no runtime
    // a test builds traces to the real platform with a developer's own keys.
    setupFiles: ["../core/vitest.setup.ts"],
    include: ["src/**/*.test.ts"],
    // These suites deliberately exercise the protocol's maximum bounds inside
    // jsdom: the DOM-query cap builds 5001 roots and scans 5000 of them, and the
    // snapshot-control suites paginate multi-page tables. Measured here with
    // --maxWorkers=1:
    //
    //   caps scanned roots ....................... 5383ms
    //   hard-bounds table/header/row/column ...... 4295ms
    //   returns only whole rows under budget ..... 3073ms
    //   rewinds from page 2 before aggregating ... 2944ms
    //
    // Against Vitest's 5000ms default that is 0.6x-1.1x of budget, so the suite
    // failed non-deterministically from a clean clone -- and "caps scanned
    // roots" exceeds the default outright, so it failed even run on its own.
    // Only ~850ms of that worst case is jsdom building the DOM; the remainder is
    // the capped scan under test.
    //
    // This bounds a hang, it does not relax an assertion: every expectation is
    // unchanged, and a genuinely hung test still fails at 30s.
    testTimeout: 30_000
  }
}));
