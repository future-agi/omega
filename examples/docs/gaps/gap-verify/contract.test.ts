// The contract parser keeps only quotes of the task; the module composes the check; `/app` paths map
// to the attempt's root; a commit becomes a final-state check; and the four acceptance cases.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mapLogicalWorkspacePath, parseContract, propertyStrength } from "@omega/core";
import { TASK, main } from "./contract.ts";

export const EXPECTED = [
  "deliverables: /app/out.txt",
  'stated check: cat /app/out.txt -> {"kind":"equals_text","text":"ok"}',
  "properties:   runs",
  "size limits:  /app/out.txt <= 64",
  "composed:     cd /work 2>/dev/null || true; set -o pipefail; ...",
  "mapped:       /work/out.txt; cat /work/out.txt",
  'final state:  test -z "$(git status --porcelain)" && git log -1 --format=%s -> {"kind":"equals_text","text":"ship"}',
  "property:     Python heredoc true, spec in OMEGA_PROP true, no Python gives insufficient",
  "accept true  verified       fail-closed passed=true",
  "accept true  abstain-accept fail-closed passed=true",
  "accept false keep-trying    fail-closed passed=false",
  "accept false failed         fail-closed passed=false"
];

test("parser, composer, path mapping, final-state check and acceptance", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});

test("the parser tolerates fences and prose, and refuses what is not in the task", () => {
  const fenced = "Here it is:\n```json\n" + JSON.stringify({ deliverables: ["out.txt"] }) + "\n```";
  assert.deepEqual(parseContract(fenced, TASK)?.deliverables, ["/app/out.txt"]);
  assert.equal(parseContract("no json here", TASK), undefined);
  assert.equal(parseContract(JSON.stringify({ sizeLimits: [{ path: "/app/out.txt", maxBytes: 99 }] }), TASK)
    ?.sizeLimits.length, 0, "a limit the task never states is dropped");
  assert.equal(mapLogicalWorkspacePath("/etc/passwd", "/work"), "/etc/passwd", "only /app paths move");
  assert.equal(propertyStrength("runs"), "strong");
  assert.equal(propertyStrength("json"), "weak");
});
