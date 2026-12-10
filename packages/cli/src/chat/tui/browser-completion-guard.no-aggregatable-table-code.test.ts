import { describe, expect, it } from "vitest";
import { OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE } from "@omega/browser-tools-provider";
import { NO_AGGREGATABLE_TABLE_CODE } from "./browser-completion-guard.js";

// The guard has to branch on the provider's typed "this page has no table" code, but it may not
// STATICALLY import the provider: `tool-runtime.ts` loads that package lazily so a chat session that
// never browses never pays for Playwright, and this file runs in the TUI turn loop. So the literal is
// mirrored — and a mirrored literal is exactly the kind that rots silently. This test is the seam:
// it imports the provider for real (test time only) and fails the moment the two diverge, which is
// the moment the guard would stop recognising the condition and quietly resume demanding an
// aggregate no page can produce.
describe("no-aggregatable-table code", () => {
  it("matches the provider's exported code exactly", () => {
    expect(NO_AGGREGATABLE_TABLE_CODE).toBe(OMEGA_BROWSER_NO_AGGREGATABLE_TABLE_CODE);
  });
});
