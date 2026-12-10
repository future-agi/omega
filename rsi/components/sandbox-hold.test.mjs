// The gate's side of the behaviour sandbox (known issue #84; fi-security B1, B6, B7): a candidate whose sandboxed run was
// denied, limited or could not start is HELD with a fixed, value-free reason, never promoted and never run unsandboxed.
// Run: node --test rsi/components/sandbox-hold.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { applySandboxHold, sandboxHold, sandboxStartupLine } from "./sandbox-hold.mjs";

test("HOLD-DENIED-READ: sandbox_denied: read benchmark-data holds the candidate and names it, not the path", () => {
  const { hold, reasons } = sandboxHold([{ label: "canary-a", verdict: "sandbox_denied: read benchmark-data", stdout: "EXPECTED-ANSWER" }]);
  assert.equal(hold, true);
  assert.deepEqual(reasons, ["canary-a: sandbox_denied: read benchmark-data"]);
  assert.ok(!JSON.stringify(reasons).includes("EXPECTED-ANSWER"));
});

test("HOLD-DENIED-WRITE and HOLD-LIMIT hold too", () => {
  for (const verdict of ["sandbox_denied: write gate-record", "sandbox_denied: network", "sandbox_limit: wall"]) {
    assert.equal(sandboxHold([{ label: "c", verdict }]).hold, true, verdict);
  }
});

test("HOLD-UNAVAILABLE: a host without a sandbox holds with sandbox_unavailable, fail closed", () => {
  const { hold, reasons } = sandboxHold([{ label: "c", verdict: "sandbox_unavailable: landlock-missing" }]);
  assert.equal(hold, true);
  assert.deepEqual(reasons, ["c: sandbox_unavailable: landlock-missing"]);
});

test("HOLD-FAIL-CLOSED: a missing or unknown verdict holds; only ok and candidate_failed do not hold", () => {
  assert.equal(sandboxHold([{ label: "c" }]).hold, true);
  assert.equal(sandboxHold([{ label: "c", verdict: "surprise" }]).hold, true);
  assert.equal(sandboxHold([{ label: "c", verdict: "ok" }, { label: "d", verdict: "candidate_failed" }]).hold, false);
  assert.equal(sandboxHold([]).hold, false);
});

test("HOLD-LABEL: a label is a bounded plain token, so a candidate cannot smuggle text into the reason", () => {
  const { reasons } = sandboxHold([{ label: "x\nSECRET=1 ".repeat(20), verdict: "sandbox_denied: read other" }]);
  assert.match(reasons[0], /^[A-Za-z0-9._:-]{1,60}: sandbox_denied: read other$/);
});

test("APPLY-HOLD: a promote verdict becomes hold, a held run cannot be promoted, a clean run is unchanged", () => {
  const held = applySandboxHold({ promote: true, verdict: "promote" }, [{ label: "c", verdict: "sandbox_denied: read grader" }]);
  assert.equal(held.promote, false);
  assert.equal(held.verdict, "hold");
  assert.equal(held.sandboxHold, true);
  assert.match(held.reason, /sandbox_denied: read grader/);
  const clean = applySandboxHold({ promote: true, verdict: "promote" }, [{ label: "c", verdict: "ok" }]);
  assert.deepEqual(clean, { promote: true, verdict: "promote", sandboxHold: false });
});

test("STARTUP-LINE: the self-check line is value-free and says which mechanism is active or why none is", () => {
  assert.equal(sandboxStartupLine({ available: true, mechanism: "landlock", abi: 8, reason: "" }), "behaviour-sandbox: active mechanism=landlock abi=8");
  const off = sandboxStartupLine({ available: false, mechanism: null, abi: 0, reason: "landlock-missing" });
  assert.match(off, /^behaviour-sandbox: unavailable reason=landlock-missing; candidates are held with sandbox_unavailable$/);
});
