// Challenge 1's solution: the run stops twice, once per sign-off, and publishes only after both;
// a refusal at the second sign-off holds the release.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOmega, createProviderFromModel } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "@future-agi/omega-core/testing";
import { readEffects, releaseTools } from "../01-draft-and-wait.ts";
import { pendingSignOffs, runStore } from "../02-decide-later.ts";
import { draftExchange } from "../checkpoint.ts";
import { decideAs, main, twoKeyRelease } from "./01-two-sign-offs.ts";

const RELEASE = { version: "3.0.0", changes: ["New sign-in flow"] };

test("both sign-offs approve: the release waits twice, then publishes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-challenge-1-"));
  try {
    const { result } = await withReplay({ exchanges: [draftExchange(RELEASE)] }, () => main(dir));
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "after the release manager: waiting",
      "after security: succeeded"
    ]);
    assert.equal(result.status, "succeeded");
    assert.deepEqual(readEffects(dir).map((effect) => effect.op), ["tag", "publish", "announce"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security refuses after the release manager approved: the release is held", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-challenge-1b-"));
  try {
    const { result: run } = await withReplay({ exchanges: [draftExchange(RELEASE)] }, () => {
      const app = createOmega({ // built inside the replay: a provider keeps the fetch it was built with
        providers: [createProviderFromModel(MODELS.openai)],
        tools: releaseTools(dir)
      });
      return app.runWorkflow(twoKeyRelease, RELEASE);
    });
    const record = await runStore(dir).save({ workflow: twoKeyRelease.workflow, input: { input: RELEASE }, run });
    await decideAs(dir, record.id, "release-manager", { approved: true, reason: "OK" });
    assert.deepEqual((await pendingSignOffs(dir)).map((signOff) => signOff.approvalId), ["security"]);
    const held = await decideAs(dir, record.id, "security", { approved: false, reason: "Pen test first." });
    assert.equal(held.status, "succeeded");
    assert.deepEqual(readEffects(dir).map((effect) => effect.op), ["hold"]);
    const approvals = held.input.metadata?.workflowApprovals as Record<string, { approved: boolean }>;
    assert.deepEqual(Object.keys(approvals), ["release-manager", "security"], "both decisions are kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
