// The CLI's --policy and --require-* flags: a JSON policy is used as given, a flag adds its gate and
// keeps the JSON policy's own requirements, and an unknown name fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-flags.ts";

test("JSON policies, --require-* flags, --approve and an unknown policy name", () => {
  const { lines, exits } = main();
  const block = (index: number) => {
    const starts = lines.flatMap((line, at) => (line.startsWith("$ omega") ? [at] : []));
    return lines.slice(starts[index]! + 1, starts[index + 1] ?? lines.length);
  };
  // A JSON policy: its id is recorded, and requireEvalPass makes the eval gate required.
  assert.deepEqual(block(0), [
    "Omega release: review_required",
    "Policy: canary",
    "- REQUIRED PASSED contract: Contract contract_6d65edc21f42 is ready.",
    "- REQUIRED PENDING eval: No eval or workflow eval suite result is attached.",
    "(32 more lines: the record header and the optional gates)",
    "(exit 0)"
  ]);
  // A --require-* flag adds its gate on top of the JSON policy.
  assert.ok(block(1).includes("- REQUIRED PENDING sdk_conformance: No generated SDK conformance report is attached."));
  assert.ok(block(1).includes("- REQUIRED PENDING eval: No eval or workflow eval suite result is attached."));
  // A --require-* flag only adds: requireBenchmarkEvidence from the JSON stays, beside the flag's gate.
  assert.ok(block(2).includes("- REQUIRED PENDING model_provider: No model provider smoke evidence is attached."));
  assert.ok(block(2).includes("- REQUIRED PENDING benchmark: No benchmark gate evidence is attached."));
  // --approve attaches an approved review for the manual_approval gate; a policy without an id is custom.
  assert.deepEqual(block(3).slice(0, 2), ["Omega release: ready", "Policy: custom"]);
  assert.ok(block(3).includes("- REQUIRED PASSED manual_approval: 1 approval attached."));
  // A name that is not development, release or enterprise is parsed as JSON, and fails.
  assert.deepEqual(block(4), ['Unexpected token \'s\', "staging" is not valid JSON', "(exit 1)"]);
  assert.deepEqual(exits, [0, 0, 0, 0, 1], "release create exits 0 for a record that is not blocked, 1 on bad input");
});
