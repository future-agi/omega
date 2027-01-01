// The ship-to-production tutorial's challenge solutions, each run keyless and checked for its effect.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@future-agi/omega-core/testing";
import { startDesk } from "../checkpoint.ts";
import { skipsPolicyExchanges, suiteExchanges } from "../fakes.ts";
import { gateRelease } from "../release-gate.ts";
import { candidate, main as catchRegression } from "./01-catch-a-regression.ts";
import { main as requireSignOff } from "./02-require-a-sign-off.ts";
import { main as rollBack } from "./03-roll-back.ts";

test("challenge 1: the candidate fails two cases, and they become a regression suite", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-tutorial-regressions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "desk.regressions.json");
  const { result, requests } = await withReplay({ exchanges: skipsPolicyExchanges() }, () => catchRegression(out));
  assert.equal(requests[0]!.view.system, candidate.spec.instructions);
  assert.deepEqual([result.result.passedCases, result.result.failedCases], [1, 2]);
  const saved = JSON.parse(await readFile(out, "utf8")) as { id: string; cases: { id: string; tags: string[] }[] };
  assert.equal(saved.id, "support-desk-regressions");
  assert.deepEqual(saved.cases.map((item) => item.id), ["support-desk-eligible-refund", "support-desk-late-refund"]);
  assert.equal(saved.cases.every((item) => item.tags.includes("regression")), true);
  assert.equal(log.mock.calls.length, 3);
});

test("challenge 2: without the sign-off the release waits; with it, the release is ready", async () => {
  const desk = await startDesk();
  try {
    const health = `${desk.url}/health`;
    const waiting = await withReplay({ exchanges: suiteExchanges() }, () => requireSignOff(health));
    assert.deepEqual([waiting.result.status, waiting.result.gates.find((g) => g.id === "manual_approval")?.status], ["review_required", "pending"]);
    const approval = { id: "sign-off-1", reviewerId: "release-lead", status: "approved" } as const;
    const signed = await withReplay({ exchanges: suiteExchanges() }, () => requireSignOff(health, [approval]));
    assert.deepEqual([signed.result.status, signed.result.gates.find((g) => g.id === "manual_approval")?.status], ["ready", "passed"]);
  } finally {
    await desk.stop();
  }
});

test("challenge 3: the rollback is a new record that names the promoted one, and cannot be promoted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const desk = await startDesk();
  try {
    const { result: ready } = await withReplay({ exchanges: suiteExchanges() }, () => gateRelease(`${desk.url}/health`, "1.4.0"));
    const rolledBack = rollBack(ready);
    assert.equal(rolledBack.status, "rolled_back");
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "rolled_back in production, rollbackOf the promoted record",
      "promote it again: Agent release '<release id>' is rolled_back and cannot be promoted."
    ]);
  } finally {
    await desk.stop();
  }
});
