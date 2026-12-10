// Release operations: one worker cycle promotes a passing release; the nightly jobs block a
// regressed release, alert on it, catch route drift, and record the night; and the stores, the
// dispatchers and the proof suite behave as the page says.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FileAgentReleaseOnlineEvalWorkerRunStore,
  InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore,
  InMemoryAgentReleaseDeploymentDriftAlertDispatchStore,
  InMemoryAppProofBundleDriftAlertDispatchStore,
  InMemoryAgentReleaseScorecardAlertDispatchStore,
  createAgentReleaseRecord,
  createOmegaLiveProofSuite,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchModelRoutePolicyDriftAlertDeliveryPlan,
  runAgentReleaseOnlineEvalWorkerCycle,
  type AgentReleaseRecord,
  type AgentReleaseRegistry
} from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { main as decisionsOutput } from "./decisions-output.ts";
import { main as decisions } from "./decisions.ts";
import { main as dispatch } from "./dispatch.ts";
import { main as drift } from "./drift.ts";
import { main as schedule } from "./schedule.ts";
import { main as dispatchOutput } from "./dispatch-output.ts";
import { main as driftOutput } from "./drift-output.ts";
import { main as nightlyOutput } from "./nightly-output.ts";
import { main as proofSuite } from "./proof-suite.ts";
import { main as scheduleOutput } from "./schedule-output.ts";
import { main as nightly } from "./nightly.ts";
import { anthropicResponder, openaiResponder } from "./nightly-replies.ts";
import { main as smallestOutput } from "./smallest-output.ts";
import { main as smallest } from "./smallest.ts";
import { withVendorsReplay } from "./vendors-replay.ts";

function captured(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }) {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => lines.push(args.join(" ")));
  return lines;
}

test("smallest: the window passes and auto_promote writes a promoted release", async (t) => {
  const lines = captured(t);
  const { result, requests } = await smallestOutput();
  assert.deepEqual(lines, [
    "promoted: Release promoted to production after scheduled online eval gate passed.",
    "now promoted: support-desk in production"
  ]);
  assert.equal(requests.length, 3, "one request per smoke case");
  assert.equal(result.run.windows[0]?.status, "passed");
  assert.equal((await result.registry.listReleases()).length, 2, "the staged release and the promoted one");
});

test("nightly: blocked, alerted, drift caught, the night recorded, all in files", async (t) => {
  captured(t);
  const { result, requests, dir } = await nightlyOutput(true);
  try {
    assert.deepEqual(result.lines.slice(0, 9), [
      "online eval worker: promotion_blocked",
      "  v1: 3/3 smoke runs passed, ready",
      "  v2: 1/3 smoke runs passed, not_ready",
      "cron again at 02:15: skipped, next run 2026-09-28T02:00:00.000Z",
      "scorecard alert score_regression (critical), v2 vs v1: delivered to file",
      "scorecard alert readiness_regression (critical), v2 vs v1: delivered to file",
      "scorecard alert blocking_regression (critical), v2 vs v1: delivered to file",
      "route drift worker: attention_required; rollback_recommended, fallback rate 0.75 tonight vs 0 " +
        "when promoted; alert sent",
      "live proof suite: failed; staging failed, route-policy failed, anthropic-live skipped"
    ]);
    assert.equal(result.lines[9], "files: alerts.jsonl, online-eval-runs.json, releases.json, " +
      "route-drift-runs.json, route-policies.json, scorecard-dispatches.json");
    // The alert file holds the three scorecard alerts and the one route-drift alert.
    const alerts = readFileSync(join(dir, "alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(alerts.length, 4);
    // The skipped cycle was not recorded: one run on file.
    const runs = await new FileAgentReleaseOnlineEvalWorkerRunStore(join(dir, "online-eval-runs.json")).listRuns();
    assert.equal(runs.length, 1);
    // Tonight OpenAI failed three calls and Anthropic answered them.
    const vendors = requests.filter((r) => r.view.system.startsWith("Answer briefly.")).map((r) => r.url);
    assert.equal(vendors.filter((u) => u.includes("anthropic")).length, 3);
    assert.equal(result.suite.receipt.status, "failed");
    // The status recommends a rollback, but the flag needs a previous version to roll back to.
    const [comparison] = result.drift.comparisons;
    assert.equal(comparison?.status, "rollback_recommended");
    assert.equal(comparison?.rollbackRecommended, false);
    assert.equal(result.promoted.previousVersionId, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the route-drift dispatcher sends file and webhook sinks; a sink with nowhere to send is skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "drift-"));
  try {
    const delivery = (id: string, sinkKind: "file" | "webhook", target?: string) => ({
      id, sinkId: id, sinkKind, ...(target !== undefined ? { target } : {}), alertId: "a", severity: "critical" as const,
      status: "rollback_recommended" as const, policyRecordId: "p", policyId: "p", routerId: "r",
      title: "t", message: "m", dedupeKey: id, cadence: "manual" as const, createdAt: "2026-09-27T02:00:00.000Z"
    });
    const plan = {
      id: "plan", generatedAt: "2026-09-27T02:00:00.000Z", fingerprint: "f", scheduleId: "s",
      cadence: "manual" as const, sinks: [], alerts: [], suppressions: [], summary: {},
      deliveries: [
        delivery("file", "file", join(dir, "alerts.jsonl")),
        delivery("hook", "webhook", "http://127.0.0.1:9/hook"),
        delivery("bare", "webhook")
      ]
    };
    const dry = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(plan);
    assert.equal(dry.status, "dry_run");
    assert.equal(existsSync(join(dir, "alerts.jsonl")), false, "a dry run writes nothing");
    const posted: string[] = [];
    const sent = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(plan, {
      execute: true,
      httpPost: async (request) => {
        posted.push(request.url);
        return { ok: true, status: 200 };
      }
    });
    assert.deepEqual(sent.records.map((r) => r.status), ["sent", "sent", "skipped"]);
    assert.equal(readFileSync(join(dir, "alerts.jsonl"), "utf8").trim().split("\n").length, 1);
    assert.deepEqual(posted, ["http://127.0.0.1:9/hook"], "the webhook delivery was posted");
    assert.match(sent.records[2]!.error ?? "", /requires an http\(s\) target/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scorecard dispatch is a dry run unless dryRun is false; the four stores keep dispatches", async (t) => {
  captured(t);
  const dir = mkdtempSync(join(tmpdir(), "alerts-"));
  try {
    const run = await nightlyOutput(true);
    const plan = run.result.plan;
    const store = new InMemoryAgentReleaseScorecardAlertDispatchStore();
    const dry = await dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, { store });
    assert.equal(dry.dryRun, true);
    assert.ok(dry.records.every((r) => r.status === "dry_run"));
    assert.equal((await store.listDispatches()).length, 1);
    rmSync(run.dir, { recursive: true, force: true });

    for (const Store of [
      InMemoryAgentReleaseDeploymentDriftAlertDispatchStore,
      InMemoryAppProofBundleDriftAlertDispatchStore,
      InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore
    ]) {
      const kept = new Store();
      const dispatch = { id: "d1", planId: "p1", planFingerprint: "f", dispatchedAt: "2026-09-27T02:00:00.000Z",
        dryRun: true, fingerprint: "g", records: [], summary: {} };
      await kept.recordDispatch(dispatch as never);
      assert.equal((await kept.getDispatch("d1"))?.planId, "p1");
      assert.equal((await kept.listDispatches({ planId: "p1" })).length, 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker cycle that throws is recorded as failed, not thrown", async () => {
  const release: AgentReleaseRecord = createAgentReleaseRecord({
    agent: { id: "a", name: "A", instructions: "x", model: "echo" }, environment: "staging"
  });
  const broken = { saveRelease: async () => { throw new Error("registry offline"); } } as unknown as AgentReleaseRegistry;
  const record = await runAgentReleaseOnlineEvalWorkerCycle({
    schedule: { id: "s", intervalMs: 1000, statuses: [release.status], promotionGate: { mode: "gate" } },
    releases: [release], observations: [], releaseStore: broken, now: "2026-09-27T02:00:00.000Z"
  });
  assert.equal(record.status, "failed");
  assert.match(record.error ?? "", /registry offline/);
});

test("the live proof suite: a skipped required check warns; no checks throws", () => {
  const suite = createOmegaLiveProofSuite({
    generatedAt: "2026-09-27T02:00:00.000Z",
    checks: [
      { id: "openai", kind: "model_provider_smoke", status: "passed" },
      { id: "anthropic", kind: "model_provider_smoke", skipReason: "no key" }
    ]
  });
  assert.equal(suite.status, "warning");
  const optional = createOmegaLiveProofSuite({
    checks: [
      { id: "openai", kind: "model_provider_smoke", status: "passed" },
      { id: "anthropic", kind: "model_provider_smoke", skipReason: "no key", required: false }
    ]
  });
  assert.equal(optional.status, "passed");
  assert.equal(createOmegaLiveProofSuite({ checks: [{ id: "x", kind: "custom", error: "boom" }] }).status, "failed");
  assert.throws(() => createOmegaLiveProofSuite({ checks: [] }), /at least one check/);
});

test("the examples run directly too", async (t) => {
  captured(t);
  await withRoutedReplay("openai:gpt-4o-mini", openaiResponder(), () => smallest());
  const dir = mkdtempSync(join(tmpdir(), "nightly-direct-"));
  try {
    const responders = { "openai:gpt-4o-mini": openaiResponder(), "anthropic:claude-sonnet-4-6": anthropicResponder() };
    const { result } = await withVendorsReplay(responders, () => nightly(dir));
    assert.equal(result.run.status, "promotion_blocked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scorecard alerts reach a webhook through httpPost; a sink without a target is skipped", async (t) => {
  captured(t);
  const run = await nightlyOutput(true);
  try {
    const { createAgentReleaseScorecardAlertDeliveryPlan } = await import("@omega/core");
    const plan = createAgentReleaseScorecardAlertDeliveryPlan(run.result.history, {
      generatedAt: "2026-09-27T02:00:00.000Z",
      sinks: [{ id: "hook", kind: "webhook", target: "https://alerts.example.com/hook" }, { id: "chat", kind: "team_chat" }]
    });
    const posted: string[] = [];
    const result = await dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, {
      dryRun: false,
      httpPost: async (request) => { posted.push(request.url); return { ok: true, status: 202 }; }
    });
    const byKind = (kind: string) => result.records.filter((r) => r.sinkKind === kind);
    assert.ok(byKind("webhook").every((r) => r.status === "delivered" && r.transport === "http"));
    assert.equal(posted.length, byKind("webhook").length);
    assert.ok(byKind("team_chat").every((r) => r.status === "skipped"));
  } finally {
    rmSync(run.dir, { recursive: true, force: true });
  }
});

test("a failed route-drift cycle is due again after its backoff, up to retryLimit", async () => {
  const { runModelRoutePolicyDriftWorkerCycle, modelRoutePolicyDriftWorkerDueState } = await import("@omega/core");
  const schedule = { id: "drift", intervalMs: 24 * 60 * 60 * 1000, retryLimit: 1, retryBackoffMs: 60_000 };
  const broken = { id: "p", policyId: "p", routerId: "r", status: "promoted", updatedAt: "x", version: 1 };
  const failed = await runModelRoutePolicyDriftWorkerCycle({
    schedule, policies: [broken as never], events: [], now: "2026-09-27T02:00:00.000Z"
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.nextRetryAt, "2026-09-27T02:01:00.000Z");
  const retry = modelRoutePolicyDriftWorkerDueState(schedule, [failed], "2026-09-27T02:01:30.000Z");
  assert.deepEqual([retry.due, retry.reason, retry.nextAttempt], [true, "retry", 2]);
  const before = modelRoutePolicyDriftWorkerDueState(schedule, [failed], "2026-09-27T02:00:30.000Z");
  assert.equal(before.due, false);
});

test("gate modes: not_requested, ready, promoted, and already_promoted with the window kept apart", async (t) => {
  const lines = captured(t);
  const { result: { registry, smoke }, requests } = await decisionsOutput();
  assert.deepEqual(lines, [
    "staging observe: not_requested, run completed",
    "staging gate: ready, run completed",
    "staging auto_promote: promoted, run promoted",
    "production auto_promote: already_promoted, run completed"
  ]);
  assert.equal(requests.length, 3, "one smoke run, judged four times");
  const statuses = async () => (await registry.listReleases()).map((r) => `${r.environment} ${r.status}`).sort();
  assert.deepEqual(await statuses(), ["production promoted", "staging ready"]);

  // With the window attached (the default) and the default statuses, a promoted release is
  // re-derived as ready, and auto_promote saves another promoted copy.
  const [promoted] = await registry.listReleases({ status: "promoted" });
  const { createAgentOnlineEvalObservationsFromEvalSuiteResult } = await import("@omega/core");
  const again = await runAgentReleaseOnlineEvalWorkerCycle({
    schedule: { id: "again", intervalMs: 1000, policy: { minObservations: 3, minPassRate: 1 },
      promotionGate: { mode: "auto_promote" } },
    releases: [promoted!],
    observations: createAgentOnlineEvalObservationsFromEvalSuiteResult(promoted!, smoke),
    releaseStore: registry
  });
  assert.equal(again.promotionDecisions[0]?.status, "promoted");
  assert.deepEqual(await statuses(), ["production promoted", "production ready", "staging ready"]);
});

test("route drift: a warning is watch, a completed run and a warning alert; requiring the id fails", async (t) => {
  const lines = captured(t);
  await driftOutput();
  assert.deepEqual(lines, [
    "requirePolicyIdMatch false: watch, run completed; expected_provider_selection warning, " +
      "policy_id_seen warning; alert warning",
    "requirePolicyIdMatch true: rollback_recommended, run attention_required; " +
      "expected_provider_selection warning, policy_id_seen failed; alert critical"
  ]);
});

test("dispatch: a kind filter suppresses, a webhook is posted, an outbox is written, no target skips", async (t) => {
  const lines = captured(t);
  const { posts, plan } = await dispatchOutput();
  assert.deepEqual(lines, [
    "plan: 7 deliveries, 2 suppressed (kind_filtered)",
    "pager: 1 delivered via http",
    "chat: 3 delivered via outbox",
    "mail: 3 skipped: email sink requires an http(s) target, metadata.outboxPath, or a custom sender."
  ]);
  assert.deepEqual(posts.map((p) => p.url), ["https://alerts.example.com/release"]);
  assert.equal(plan.cadence, "manual");
  assert.ok(plan.sinks.every((sink) => sink.minSeverity === "warning"), "the default floor");
});

test("proof suite: a required skip warns, an optional skip does not", async (t) => {
  const lines = captured(t);
  await proofSuite();
  assert.deepEqual(lines, [
    "one key missing    warning: openai passed, anthropic skipped",
    "missing, optional  passed: openai passed, anthropic skipped"
  ]);
});

test("schedule: only the due firings run, and only they are recorded", async (t) => {
  const lines = captured(t);
  await scheduleOutput();
  assert.deepEqual(lines, [
    "2026-09-27T02:00: completed",
    "2026-09-27T02:15: skipped, due at 2026-09-28T02:00",
    "2026-09-28T01:59: skipped, due at 2026-09-28T02:00",
    "2026-09-28T02:00: completed",
    "runs recorded: 2"
  ]);
});

test("the operations examples run directly too", async (t) => {
  captured(t);
  const { result } = await withRoutedReplay("openai:gpt-4o-mini", openaiResponder(), () => decisions());
  assert.equal((await result.registry.listReleases({ status: "promoted" })).length, 1);
  const dir = mkdtempSync(join(tmpdir(), "ops-direct-"));
  try {
    const responders = { "openai:gpt-4o-mini": openaiResponder(), "anthropic:claude-sonnet-4-6": anthropicResponder() };
    await withVendorsReplay(responders, () => drift(dir));
    assert.equal(readFileSync(join(dir, "route-policies.json"), "utf8").includes("support-routing"), true);
    await schedule(dir);
    const night = await nightlyOutput(true);
    try {
      const { dispatched } = await dispatch(night.result.history, dir);
      // With no stand-in for the webhook, the network guard stops the post: the delivery is recorded
      // as failed and does not throw, and the outbox and skipped deliveries go ahead.
      const status = (sinkId: string) => [...new Set(dispatched.records.filter((r) => r.sinkId === sinkId).map((r) => r.status))];
      assert.deepEqual([status("pager"), status("chat"), status("mail")], [["failed"], ["delivered"], ["skipped"]]);
    } finally {
      rmSync(night.dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
