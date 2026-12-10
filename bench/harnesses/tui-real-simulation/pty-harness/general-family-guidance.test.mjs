import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { toolathlonFixtureInstructions } from "./toolathlon-environment.mjs";

// Tokens that would indicate a task-specific answer leaked into GENERAL
// operating guidance. None of these may appear in any guidance string — the
// guidance must teach mechanism only, never the answer to any concrete task.
const FORBIDDEN_TASK_TOKENS = [
  "taxi",
  "django",
  "sympy",
  "reimbursement",
  "warnings.warn",
  "removedindjango",
];

function assertNoTaskSpecificTokens(text) {
  for (const token of FORBIDDEN_TASK_TOKENS) {
    assert.equal(
      text.toLowerCase().includes(token),
      false,
      `guidance must not contain task-specific token: ${token}`,
    );
  }
  // No PR / issue numbers, counts, or other bare integers baked in as answers.
  assert.doesNotMatch(text, /#\d+/u);
  assert.doesNotMatch(text, /\b\d+\b/u);
}

// augmentSWEbenchTurn is a helper nested inside main() (not exportable), so the
// SWE-family guidance is asserted by extracting the function body from source —
// the same technique the WebArena guidance test uses for its prompt builder.
function extractSWEbenchGuidance() {
  const source = readFileSync(new URL("./batch-drive.mjs", import.meta.url), "utf8");
  const builder = /function augmentSWEbenchTurn[\s\S]*?\n\}\n\nfunction augmentTau2TelecomTurn/u.exec(source)?.[0] ?? "";
  assert.notEqual(builder, "", "augmentSWEbenchTurn must be extractable from source");
  return builder;
}

test("SWE-family turn builder carries general upstream-PR / minimal-diff / exact-string guidance", () => {
  const builder = extractSWEbenchGuidance();
  assert.match(builder, /references an upstream PR, commit, or fix/u);
  assert.match(builder, /reproduce exact user-facing strings/u);
  assert.match(builder, /VERBATIM/u);
  assert.match(builder, /Prefer the SMALLEST change that fixes the root cause/u);
  assert.match(builder, /switching numerical methods\/solvers/u);
  assert.match(builder, /mathematically exact representable value/u);
});

test("SWE-family guidance is gated to swe-bench families only", () => {
  const builder = extractSWEbenchGuidance();
  // The builder returns the untouched turn unless the family matches ^swe-bench.
  assert.match(builder, /\/\^swe-bench\/i\.test/u);
});

test("SWE guidance sentence bakes in no task-specific answer", () => {
  const builder = extractSWEbenchGuidance();
  // Pull just the newly added guidance string literal (from its opening anchor
  // to its terminal phrase) and audit that isolated sentence.
  const guidance = /When the issue or prompt references an upstream PR[\s\S]*?reproduces it exactly\./u.exec(builder)?.[0] ?? "";
  assert.notEqual(guidance, "");
  assertNoTaskSpecificTokens(guidance);
});

test("toolathlon fixture instructions carry general integrity + subset-filter guidance", () => {
  const instructions = toolathlonFixtureInstructions({ paths: { workspace: "/workspace" } });

  // Integrity / check-and-fix-ALL guidance.
  assert.match(instructions, /mechanically ENUMERATE every relevant element/u);
  assert.match(instructions, /does not resolve to an existing definition as a DEFECT/u);
  assert.match(instructions, /never claim completion/u);

  // Subset-filter guidance.
  assert.match(instructions, /restricts work to a subset defined by an attribute/u);
  assert.match(instructions, /EXCLUDE non-matching items/u);
  assert.match(instructions, /never assume a folder\/collection is homogeneous/u);
});

test("toolathlon guidance bakes in no task-specific answer", () => {
  const instructions = toolathlonFixtureInstructions({ paths: { workspace: "/workspace" } });
  // Drop only the workspace-path sentence, then audit the general guidance.
  const guidance = instructions.replace(/Your accessible workspace directory is[^.]*\./u, "");
  assertNoTaskSpecificTokens(guidance);
});
