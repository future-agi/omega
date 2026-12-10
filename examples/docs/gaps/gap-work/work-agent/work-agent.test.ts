// The work agent's pieces, keyless. The harness, the category table, the safety floor, the citation
// binder, the reality harness, the proof pack, the planner, the executor and the local sandbox are
// the real runtime; where a model writes the plan, a recorded reply plays it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelPlanner, hashCanonical, isModelPlannerError, verifyProofPack } from "@omega/core";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as citations } from "./citations.ts";
import { main as plannerOutput } from "./planner-output.ts";
import { MODEL, PLAN_REPLY, responder } from "./planner-replies.ts";
import { main as planner, plannerModel } from "./planner.ts";
import { startPlanHost } from "./plan-host.ts";
import { main as proofPack } from "./proof-pack.ts";
import { main as safety } from "./safety.ts";
import { main as smallest } from "./smallest.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

test("smallest: seven categories, overrides applied, research graduates to a valid spec", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { spec } = await smallest();
  assert.deepEqual(printed(log), [
    "research   ask_first model_judge/medium",
    "code       ask_first execution/strong",
    "documents  free      execution/strong",
    "browser    ask_first external/medium",
    "operations ask_first model_judge/weak, read-only",
    "data       free      execution/strong",
    "project    ask_first execution/strong",
    'research agent: office-research, risky actions require_approval, sandbox local, duty "Cited report + source bundle"'
  ]);
  assert.deepEqual(spec.metadata?.graduatedScopes, ["net:read", "fs:workspace"]);
});

test("safety: floors refuse loosening, every tier asks, an org can only tighten", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await safety();
  assert.deepEqual(printed(log), [
    "code set to free: floor_violation",
    "always-ask classes: payments, send_comms_as_user, delete_user_data, accept_legal_terms, credential_handling, sensitive_site",
    "payments at ask_first: floor_violation",
    "free -> require_approval",
    "ask_first -> require_approval",
    "always_ask -> require_approval",
    "org tightens to: deny",
    "research tool send_email: grant_out_of_category",
    "operations with tighten deny: deny",
    "standing plan with no schedule: invalid_config"
  ]);
});

test("citations: only a claim whose source was captured binds; the oracle turns it into a receipt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { binding, receipt } = await citations();
  assert.deepEqual(printed(log), [
    "ok=false",
    "  growth: source_not_archived",
    "  hq: dangling_citation",
    "  ceo: unsourced_claim",
    "receipt for the sourced claim: passed",
    "duplicate source ids: invalid_source"
  ]);
  assert.deepEqual(binding.bindings.find((b) => b.claimId === "revenue")?.resolvedSourceIds, ["bolt-ir"]);
  assert.deepEqual(binding.unclaimedSources, []);
  assert.equal(receipt.checks?.[0]?.status ?? receipt.status, "passed");
});

test("proof pack: sealed, verifies offline, and an edit that is not re-sealed breaks it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const pack = await proofPack();
  assert.deepEqual(printed(log).slice(1), [
    "embedded: brief.md=true, crawl.tar=false",
    "as received: ok=true",
    "edited answer: integrity_mismatch",
    "edited artifact: integrity_mismatch, artifact_hash_mismatch"
  ]);
  assert.equal(pack.protocol, "omega-proof-pack/v1");

  // The seal is an unkeyed SHA-256: a sender who edits and re-seals passes the check.
  const { integrity, ...body } = JSON.parse(JSON.stringify(pack));
  body.answer = "Bolt made $300M in 2025.";
  const resealed = { ...body, integrity: { ...integrity, hash: hashCanonical(body) } };
  assert.equal(verifyProofPack(resealed).ok, true);
});

export const PLANNER_EXPECTED = [
  "plan 0: /bin/sh -c ls -S | head -5 > largest.txt -> largest.txt",
  "plan 1: tar -czf logs.tgz logs -> logs.tgz",
  "plan 2: rm -r logs [risky]",
  "risk check flagged step 2: file deletion: rm",
  "ran 0: passed, exit 0, check passed",
  "ran 1: passed, exit 0, check passed",
  "outcome: denied (step 2 (rm) needs a person)",
  "logs kept: true, archive made: true"
];

test("planner: one planning call, the risk check flags the delete, the executor stops there", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => planner(MODEL));
  assert.deepEqual(printed(log), PLANNER_EXPECTED);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.view.tools, []);
  const asked = lastUserText(requests[0]!.view);
  assert.match(asked, /Agent duty: Tidy the workspace/);
  assert.match(asked, /Constraint: keep a copy of every log until the archive exists/);
  assert.match(asked, /Task:\nlist the five largest files and archive the logs/);
  assert.equal(result.committed.length, 2, "the risky step was never run");
  assert.ok(result.committed.every((step) => step.receiptId !== undefined), "each produced file has a receipt");
});

test("host: when a person approves the risky step, the delete runs and the task completes", async () => {
  const host = await startPlanHost({
    files: { "logs/app.log": "x" },
    approve: () => ({ status: "approved" })
  });
  const { createCommandPlanExecutor } = await import("@omega/core");
  const plan = { kind: "command-plan" as const, steps: [
    { command: "tar", args: ["-czf", "logs.tgz", "logs"], expectArtifact: "logs.tgz" },
    { command: "rm", args: ["-r", "logs"], risky: true }
  ] };
  const outcome = await createCommandPlanExecutor().executeTask(host.context(plan));
  assert.equal(outcome.kind, "completed");
  assert.deepEqual(host.committed.map((step) => step.status), ["passed", "passed"]);
  await host.stop();
});

test("planner: a refusal, bad JSON and too many steps are typed errors, never a guessed plan", async () => {
  const plan = (reply: unknown) =>
    withRoutedReplay(MODEL, responder(reply), () =>
      createModelPlanner({ model: plannerModel(MODEL), maxSteps: 2 }).planFromText({ taskText: "wipe the disk" }));
  const code = async (reply: unknown) => {
    try {
      await plan(reply);
      return "planned";
    } catch (error) {
      return isModelPlannerError(error) ? error.code : String(error);
    }
  };
  assert.equal(await code({ refuse: true, reason: "destructive" }), "refused");
  assert.equal(await code("not json at all"), "invalid_json");
  assert.equal(await code(PLAN_REPLY), "too_many_steps");
  assert.equal(await code({ steps: [] }), "empty_plan");
  assert.equal(await code({ steps: [{ args: ["x"] }] }), "schema_violation");
});

test("the planner output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await plannerOutput();
  assert.deepEqual(printed(log), PLANNER_EXPECTED);
});
