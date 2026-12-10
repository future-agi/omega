// Keyless test for cookbook 31. Run: node --test examples/cookbook/31-verified-claims/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { decidePromotion } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  SCOPE,
  SERVICE_CONFIG,
  createModel,
  revalidate,
  runAuditor,
  startHarness,
  verifiedFacts,
  verifyClaims
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

async function setup() {
  const dir = tempDir("omega-cookbook-31-test-");
  const configFile = join(dir, "billing-service.json");
  writeFileSync(configFile, JSON.stringify(SERVICE_CONFIG));
  const rootDir = join(dir, "harness");
  const harness = await startHarness(rootDir);
  return { dir, configFile, rootDir, harness };
}

const CLAIMS = {
  retries: "The billing service retries a failed charge 3 times.",
  region: "The billing service runs in us-east-1.",
  timeout: "The billing service gives up on a charge after 30000 ms."
};

test("the agent's claims land as unverified claim events that no view shows", async () => {
  const { harness } = await setup();
  const model = createModel();
  const run = await runAuditor({ harness, model });

  // Two model calls: one tool turn, then the answer with tools switched off.
  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), ["note_claim"]);
  assert.equal(model.requests[1].toolChoice, "none");

  // Each tool call wrote one claim event and told the model it is unverified.
  assert.deepEqual(run.toolResults.map((result) => [result.ok, result.content.tier]), [[true, "unverified"], [true, "unverified"], [true, "unverified"]]);
  const claims = harness.os.memory.list().filter((event) => event.kind === "claim");
  assert.deepEqual(claims.map((event) => event.content.text), [CLAIMS.retries, CLAIMS.region, CLAIMS.timeout]);
  assert.deepEqual(claims[1].content.data, { setting: "region", value: "us-east-1" });
  assert.deepEqual(claims[1].scope, SCOPE);
  assert.equal(claims[1].producer.id, "config-auditor");

  // Unverified claims are hidden from the view the next session reads.
  assert.deepEqual(verifiedFacts(harness), []);
  assert.equal(run.content, "Recorded 3 claims from the runbook. None is verified yet.");
  await harness.stop();
});

test("each claim is checked against the file: true ones are promoted, the stale one is rejected", async () => {
  const { harness, configFile } = await setup();
  await runAuditor({ harness });
  const outcomes = await verifyClaims(harness, configFile);

  assert.deepEqual(
    outcomes.map(({ claim, receipt, decision, tier }) => [claim, receipt, decision, tier]),
    [
      [CLAIMS.retries, "passed", "promote", "durable"],
      [CLAIMS.region, "failed", "reject", "unverified"],
      [CLAIMS.timeout, "passed", "promote", "durable"]
    ]
  );
  // The failed receipt says why, in the check's own words.
  assert.match(outcomes[1].why, /region is eu-west-1, not us-east-1/);

  // Every decision, the rejection included, is in the promotion ledger.
  assert.deepEqual(harness.os.promotion.ledger.list().map((entry) => entry.decision.decision), ["promote", "reject", "promote"]);

  // The view now shows exactly the two promoted facts, each citing the decision that promoted it.
  const facts = verifiedFacts(harness);
  assert.deepEqual(facts.map((fact) => [fact.text, fact.tier]), [[CLAIMS.retries, "durable"], [CLAIMS.timeout, "durable"]]);
  assert.ok(facts.every((fact) => fact.promotionDecisionId?.startsWith("promo_")));
  // The receipt id is on the promote event that the recipe appended.
  const promotes = harness.os.memory.list().filter((event) => event.kind === "promote");
  assert.equal(promotes.length, 2);
  assert.ok(promotes.every((event) => event.groundTruthReceiptRef?.startsWith("gtr_")));
  await harness.stop();
});

test("the log refuses a promotion the ledger did not grant", async () => {
  const { harness, configFile } = await setup();
  await runAuditor({ harness });
  const outcomes = await verifyClaims(harness, configFile);
  const region = harness.os.memory.getEvent(outcomes[1].claimId);
  const [rejected] = harness.os.promotion.ledger.list().filter((entry) => entry.decision.decision === "reject");

  // A rejected decision cannot be appended as a promotion.
  assert.throws(
    () => harness.os.memory.append({ kind: "promote", scope: SCOPE, producer: { id: "x", source: "runtime" }, targetEventId: region.id, promotionDecision: rejected.decision }),
    (error) => error.code === "MEV_DECISION_NOT_PROMOTING"
  );

  // Nor can a "promote" decision minted outside the harness ledger, even over a passing receipt.
  const contract = harness.os.contracts.createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] });
  const receipt = await harness.os.reality.verify({ subject: { kind: "memory", id: region.id, metadata: { command: [process.execPath, "-e", "0"] } }, contract });
  const forged = decidePromotion({ subject: { kind: "memory", id: region.id }, producer: { id: "config-auditor" }, receipts: [receipt], contract });
  assert.equal(forged.decision, "promote");
  assert.throws(
    () => harness.os.memory.append({ kind: "promote", scope: SCOPE, producer: { id: "x", source: "runtime" }, targetEventId: region.id, promotionDecision: forged }),
    (error) => error.code === "MEV_DECISION_NOT_EFFECTIVE"
  );
  assert.equal(harness.os.memory.effectiveTier(region.id), "unverified");
  await harness.stop();
});

test("a config change rolls back the stale fact, and tiers survive a restart", async () => {
  const { harness, configFile, rootDir } = await setup();
  await runAuditor({ harness });
  await verifyClaims(harness, configFile);

  writeFileSync(configFile, JSON.stringify({ ...SERVICE_CONFIG, retries: 5 }));
  const rolledBack = await revalidate(harness, configFile);
  assert.deepEqual(rolledBack.map(({ claim, tier }) => [claim, tier]), [[CLAIMS.retries, "unverified"]]);
  assert.match(rolledBack[0].why, /retries is 5, not 3/);
  assert.deepEqual(verifiedFacts(harness).map((fact) => fact.text), [CLAIMS.timeout]);

  // The rollback is itself a ledger entry that points at the decision it undoes.
  const entries = harness.os.promotion.ledger.list();
  const rollback = entries.at(-1).decision;
  assert.equal(rollback.rollbackRef, entries[0].decision.id);
  assert.equal(harness.os.memory.verifyChain().ok, true);
  await harness.stop();

  // A fresh harness over the same rootDir derives the same tiers from disk.
  assert.ok(existsSync(join(rootDir, "memory", "events.jsonl")));
  assert.ok(existsSync(join(rootDir, "promotion", "decisions.jsonl")));
  const restarted = await startHarness(rootDir);
  assert.deepEqual(verifiedFacts(restarted).map((fact) => fact.text), [CLAIMS.timeout]);
  const tiers = restarted.os.memory.list().filter((event) => event.kind === "claim").map((event) => restarted.os.memory.effectiveTier(event.id));
  assert.deepEqual(tiers, ["unverified", "unverified", "durable"]);
  assert.deepEqual(restarted.os.memory.verifyChain(), { ok: true, checkedEvents: 5 });
  await restarted.stop();
});

test("promoteMemoryVerified does verify + decide + promote in one call, and refuses a failing check", async () => {
  const { harness } = await setup();
  const ok = harness.os.memory.append({ kind: "claim", scope: SCOPE, producer: { id: "config-auditor", source: "tool" }, content: { text: "ok" } });
  const result = await harness.os.promoteMemoryVerified({ eventId: ok.id, producer: { id: "config-auditor" }, verifyCommand: [process.execPath, "-e", "0"] });
  assert.equal(result.tier, "durable");
  assert.equal(result.receipt.status, "passed");

  const bad = harness.os.memory.append({ kind: "claim", scope: SCOPE, producer: { id: "config-auditor", source: "tool" }, content: { text: "bad" } });
  await assert.rejects(
    harness.os.promoteMemoryVerified({ eventId: bad.id, producer: { id: "config-auditor" }, verifyCommand: [process.execPath, "-e", "process.exit(3)"] }),
    (error) => error.code === "memory_promotion_refused" && error.decision.decision === "reject"
  );
  assert.equal(harness.os.memory.effectiveTier(bad.id), "unverified");
  // The refusal is recorded too.
  assert.deepEqual(harness.os.promotion.ledger.list().map((entry) => entry.decision.decision), ["promote", "reject"]);
  await harness.stop();
});

test("node examples/cookbook/31-verified-claims/index.mjs prints the verdicts and the briefing", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^visible before verification: 0$/m);
  assert.match(run.stdout, /^failed -> reject -> unverified: The billing service runs in us-east-1\.  \(nonzero_exit: exit 1 \(exited\): region is eu-west-1, not us-east-1\)$/m);
  assert.match(run.stdout, /^config changed, rolled back -> unverified: The billing service retries a failed charge 3 times\./m);
  assert.match(run.stdout, /next session is told:\n {2}- The billing service gives up on a charge after 30000 ms\.\n?$/);
});
