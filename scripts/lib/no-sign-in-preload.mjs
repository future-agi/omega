/**
 * Preload form of the test sign-in guard, for plain `node` and `node --test` runs:
 *
 *   node --import ./scripts/lib/no-sign-in-preload.mjs --test some.test.mjs
 *
 * The docs snippet runner (through examples/docs/_shared/preload.ts), the cookbook runner, the docs
 * output checker, the developer-guide and memory-doc example runners, `pnpm test:sdk-examples` and
 * `pnpm docs:mcp-test` load it, and every Node child of a guarded process loads it through
 * NODE_OPTIONS (see no-sign-in-guard.mjs). It installs the guard and makes a refused spawn fail the
 * run even when the code under test caught the error:
 *   - in the process running a test file under `node --test` (NODE_TEST_CONTEXT is set and the main
 *     module is a `*.test.*` file), an afterEach hook fails the test that caused it, with the message.
 *     That process owns the reports of its descendants, so a Node child that was refused fails the
 *     test too, even when the test ignored the child's exit status;
 *   - in any process, an exit hook prints the refusals (its own and, when it owns them, its
 *     descendants') and sets a non-zero exit code.
 *
 * Only a test file's own process loads `node:test`. A process the test starts inherits
 * NODE_TEST_CONTEXT too; a test hook registered there would turn it into a test reporter and corrupt
 * its stdout.
 */

import { describeSignInViolations, installSignInGuard, takeSignInViolations } from "./no-sign-in-guard.mjs";

const HOOKS = Symbol.for("omega.test.signInGuardHooks");
const testFileProcess = process.env.NODE_TEST_CONTEXT !== undefined && /\.test\.[cm]?[jt]sx?$/.test(process.argv[1] ?? "");

installSignInGuard({ ownReports: testFileProcess });

if (globalThis[HOOKS] !== true) {
  globalThis[HOOKS] = true;
  if (testFileProcess) {
    const { afterEach } = await import("node:test");
    afterEach(() => {
      const violations = takeSignInViolations();
      if (violations.length > 0) throw new Error(describeSignInViolations(violations));
    });
  }
  process.on("exit", (code) => {
    const violations = takeSignInViolations();
    if (violations.length === 0) return;
    process.stderr.write(`\n${describeSignInViolations(violations)}\n`);
    if (code === 0) process.exitCode = 1;
  });
}
