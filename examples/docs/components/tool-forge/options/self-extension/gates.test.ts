// ExtendToolsetForGapOptions: the sandbox gate, the signature gate (signature required by default,
// then the scan), a successful registration with the codegen reference and metadata on the receipt,
// and the registration gate for a duplicate name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gates.ts";

test("each gate blocks in order, and the receipt carries the proposal and metadata", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "sandbox fails        applied=false gate=sandbox: sandbox validation failed: exit 1",
    "unsigned, default    applied=false gate=signature: skill-artifact verification failed: unsigned " +
      "skill artifact (a signature is required for shared installs)",
    "unsigned, scan fails applied=false gate=signature: skill-artifact verification failed: skill " +
      "install scan blocked: calls fetch",
    "unsigned, allowed    applied=true",
    '  implementationRef=repo://tools/word_count.ts metadata={"requestedBy":"editor-agent"} reversible=true',
    "same name again      applied=false gate=registration: registry.register failed: Tool already " +
      "registered: word_count",
    'word_count("one two three") = {"words":3}'
  ]);
});
