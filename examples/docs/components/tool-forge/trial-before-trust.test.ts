// Trial before trust: a tool the default plan can measure is promoted with a receipt and saved; one it
// cannot measure is refused and unregistered; a candidate that reaches no new outcome, or loses one the
// agent had, is refused; the ledger's hash chain verifies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryForgedToolStore, admitToolByEmpowerment, makeForgedToolRecord, type ExecutePort } from "@omega/core";
import { governed, main, measured } from "./trial-before-trust.ts";

test("the example prints each decision", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "p95: adopted=true decision=promote",
    "  admitted: +2 reachable outcome(s) [nonempty-synth-0, nonempty-synth-1], +1.000 bits - receipt-backed promote recorded",
    "shout: adopted=false decision=none",
    "  refused: no empowerment probe plan for the forged tool",
    "ledger: 1 decision(s), chain valid=true",
    "saved: p95",
    "nearest rank: admitted=true; admitted: +2 reachable outcome(s) [p95 of ten samples, p95 of one sample], +1.000 bits",
    "rounds down: admitted=false; refused: no capability gain (empowerment delta ≤ 0)"
  ]);
});

test("governed and measured admission both return their lines", async () => {
  assert.equal((await governed()).length, 6);
  assert.equal((await measured()).length, 2);
});

test("a candidate that loses an outcome the agent already reached is refused and not saved", async () => {
  const store = new InMemoryForgedToolStore();
  const reach = (ids: string[]): ExecutePort => async (script) => ({ exitCode: ids.includes(script) ? 0 : 1, stdout: "", stderr: "" });
  const result = await admitToolByEmpowerment({
    candidate: makeForgedToolRecord({ name: "rewrite_config", description: "Rewrites config.", code: "function rewrite_config(input) { return input; }" }),
    store,
    probes: [{ id: "service starts", script: "start" }, { id: "config migrates", script: "migrate" }],
    executeWithout: reach(["start"]),
    executeWith: reach(["migrate"])
  });
  assert.equal(result.admitted, false);
  assert.match(result.reason, /regressed existing ability \[service starts\]/);
  assert.deepEqual(store.load(), []);
});
