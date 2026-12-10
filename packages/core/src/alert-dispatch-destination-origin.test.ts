import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileA2AAgentCardTrustProviderRotationAlertDispatchStore,
  FileAgentReleaseDeploymentDriftAlertDispatchStore,
  FileAgentReleaseScorecardAlertDispatchStore,
  FileAppProofBundleDriftAlertDispatchStore,
  FileModelRoutePolicyDriftWorkerRunStore,
  InMemoryModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  formatA2AAgentCardTrustProviderRotationAlertDispatchResult,
  formatAgentReleaseDeploymentDriftAlertDispatchResult,
  formatAgentReleaseScorecardAlertDispatchResult,
  formatAppProofBundleDriftAlertDispatchResult,
  formatModelRoutePolicyDriftWorkerRun,
  planModelRoutePolicyApplication,
  runModelRoutePolicyDriftWorkerCycle,
  summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult,
  summarizeAgentReleaseDeploymentDriftAlertDispatchResult,
  summarizeAgentReleaseScorecardAlertDispatchResult,
  summarizeAppProofBundleDriftAlertDispatchResult,
  summarizeModelRoutePolicyDriftWorkerRun,
  traceEvent,
  type A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  type AgentReleaseDeploymentDriftAlertDeliveryPlan,
  type AgentReleaseScorecardAlertDeliveryPlan,
  type AppProofBundleDriftAlertDeliveryPlan,
  type JsonObject
} from "./index.js";

const AT = "2026-11-30T00:00:00.000Z";
const SINK_ID = "ops-hook";

// Built at runtime so no literal hook URL, path token or query token sits in the source.
const PATH_TOKEN = ["T", "0".repeat(4), "B", "7".repeat(6), "q".repeat(12)].join("");
const QUERY_TOKEN = ["qv", "5".repeat(8), "z".repeat(10)].join("");
const HOOK_HOST = ["hooks", "example", "test"].join(".");
const HOOK_ORIGIN = "https://" + HOOK_HOST;
const HOOK_URL = HOOK_ORIGIN + "/services/" + PATH_TOKEN + "?token=" + QUERY_TOKEN;

interface StoredDispatchRecord {
  readonly sinkId: string;
  readonly status: string;
  readonly target?: string | undefined;
  readonly request?: JsonObject | undefined;
}

interface DispatchOutcome {
  /** The dispatch record as the dispatcher returned it. */
  readonly record: StoredDispatchRecord;
  /** The dispatch record as read back from its file store. */
  readonly stored: StoredDispatchRecord | undefined;
  /** The raw text of the dispatch store file, or the stored dispatch result of the worker run. */
  readonly storedText: string;
  /** The alert history as listed, summarized and formatted from the store. */
  readonly history: string;
  /** Whether the record kind carries a summarized HTTP request. */
  readonly hasRequest: boolean;
}

interface DispatchCase {
  readonly dir: string;
  readonly dryRun: boolean;
  readonly outboxPath?: string | undefined;
}

interface AlertKind {
  readonly name: string;
  dispatch(input: DispatchCase): Promise<DispatchOutcome>;
}

function sinkMetadata(input: DispatchCase): { readonly metadata?: JsonObject } {
  return input.outboxPath !== undefined ? { metadata: { outboxPath: input.outboxPath } } : {};
}

function scorecardPlan(input: DispatchCase): AgentReleaseScorecardAlertDeliveryPlan {
  return {
    id: "scorecard_plan", generatedAt: AT, fingerprint: "scorecard_fp", historyId: "scorecard_history", cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL, ...sinkMetadata(input) }],
    deliveries: [{
      id: "scorecard_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "scorecard_alert",
      alertKind: "multi_agent_regression", severity: "critical", releaseId: "candidate", baselineReleaseId: "baseline",
      agentId: "agent", environment: "production", title: "Scorecard regressed", message: "Scorecard regressed.",
      dedupeKey: "scorecard:ops", cadence: "manual", createdAt: AT
    }],
    suppressions: [], summary: {}
  };
}

function deploymentDriftPlan(input: DispatchCase): AgentReleaseDeploymentDriftAlertDeliveryPlan {
  return {
    id: "drift_plan", generatedAt: AT, fingerprint: "drift_fp", historyId: "drift_history", cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL, ...sinkMetadata(input) }],
    deliveries: [{
      id: "drift_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "drift_alert",
      alertKind: "target_regression", severity: "critical", releaseId: "release", reportId: "drift_report", targetId: "api",
      agentId: "agent", environment: "production", title: "Target regressed", message: "Target regressed.",
      dedupeKey: "drift:ops", cadence: "manual", createdAt: AT
    }],
    suppressions: [], summary: {}
  };
}

function appProofDriftPlan(input: DispatchCase): AppProofBundleDriftAlertDeliveryPlan {
  return {
    id: "proof_plan", generatedAt: AT, fingerprint: "proof_fp", historyId: "proof_history", cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL, ...sinkMetadata(input) }],
    deliveries: [{
      id: "proof_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "proof_alert",
      alertKind: "pass_regression", severity: "critical", bundleId: "bundle", baselineRecordId: "baseline_record",
      candidateRecordId: "candidate_record", title: "Proof regressed", message: "Proof regressed.",
      dedupeKey: "proof:ops", cadence: "manual", createdAt: AT
    }],
    suppressions: [], summary: {}
  };
}

function a2aRotationPlan(input: DispatchCase): A2AAgentCardTrustProviderRotationAlertDeliveryPlan {
  return {
    id: "rotation_plan", generatedAt: AT, fingerprint: "rotation_fp", historyId: "rotation_history", cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL, ...sinkMetadata(input) }],
    deliveries: [{
      id: "rotation_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "rotation_alert",
      alertCode: "rotation_not_ready", severity: "warning", title: "Rotation not ready", message: "Rotation not ready.",
      dedupeKey: "rotation:ops", cadence: "manual", createdAt: AT
    }],
    suppressions: [], summary: {}
  };
}

interface ReleaseAlertStore<R> {
  getDispatch(id: string): Promise<R | undefined>;
  listDispatches(): Promise<R[]>;
}

async function releaseAlertOutcome<R extends { readonly id: string; readonly records: readonly unknown[] }>(
  storePath: string,
  store: ReleaseAlertStore<R>,
  result: R,
  summarize: (result: R) => JsonObject,
  format: (result: R) => string
): Promise<DispatchOutcome> {
  const stored = await store.getDispatch(result.id);
  const listed = await store.listDispatches();
  return {
    record: result.records[0] as StoredDispatchRecord,
    stored: stored?.records[0] as StoredDispatchRecord | undefined,
    storedText: await readFile(storePath, "utf8"),
    history: [
      JSON.stringify(listed),
      ...listed.map((item) => JSON.stringify(summarize(item))),
      ...listed.map((item) => format(item))
    ].join("\n"),
    hasRequest: true
  };
}

const KINDS: readonly AlertKind[] = [
  {
    name: "release scorecard",
    async dispatch(input) {
      const storePath = path.join(input.dir, "scorecard-dispatches.json");
      const store = new FileAgentReleaseScorecardAlertDispatchStore(storePath);
      const result = await dispatchAgentReleaseScorecardAlertDeliveryPlan(scorecardPlan(input), { dryRun: input.dryRun, dispatchedAt: AT, store });
      return releaseAlertOutcome(storePath, store, result, summarizeAgentReleaseScorecardAlertDispatchResult, formatAgentReleaseScorecardAlertDispatchResult);
    }
  },
  {
    name: "deployment drift",
    async dispatch(input) {
      const storePath = path.join(input.dir, "deployment-drift-dispatches.json");
      const store = new FileAgentReleaseDeploymentDriftAlertDispatchStore(storePath);
      const result = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(deploymentDriftPlan(input), { dryRun: input.dryRun, dispatchedAt: AT, store });
      return releaseAlertOutcome(storePath, store, result, summarizeAgentReleaseDeploymentDriftAlertDispatchResult, formatAgentReleaseDeploymentDriftAlertDispatchResult);
    }
  },
  {
    name: "app proof drift",
    async dispatch(input) {
      const storePath = path.join(input.dir, "app-proof-drift-dispatches.json");
      const store = new FileAppProofBundleDriftAlertDispatchStore(storePath);
      const result = await dispatchAppProofBundleDriftAlertDeliveryPlan(appProofDriftPlan(input), { dryRun: input.dryRun, dispatchedAt: AT, store });
      return releaseAlertOutcome(storePath, store, result, summarizeAppProofBundleDriftAlertDispatchResult, formatAppProofBundleDriftAlertDispatchResult);
    }
  },
  {
    name: "a2a trust rotation",
    async dispatch(input) {
      const storePath = path.join(input.dir, "a2a-rotation-dispatches.json");
      const store = new FileA2AAgentCardTrustProviderRotationAlertDispatchStore(storePath);
      const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(a2aRotationPlan(input), { dryRun: input.dryRun, dispatchedAt: AT, store });
      return releaseAlertOutcome(
        storePath,
        store,
        result,
        summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult,
        formatA2AAgentCardTrustProviderRotationAlertDispatchResult
      );
    }
  },
  {
    name: "model route drift",
    async dispatch(input) {
      const runStore = new FileModelRoutePolicyDriftWorkerRunStore(path.join(input.dir, "model-route-drift-runs.json"));
      const run = await runModelRouteDriftCycle(runStore, input);
      const listed = await runStore.listRuns();
      const storedRun = listed.find((item) => item.id === run.id);
      return {
        record: run.dispatchResult!.records[0] as StoredDispatchRecord,
        stored: storedRun?.dispatchResult?.records[0] as StoredDispatchRecord | undefined,
        storedText: JSON.stringify(storedRun?.dispatchResult ?? null),
        history: [
          JSON.stringify(listed.map((item) => item.dispatchResult ?? null)),
          ...listed.map((item) => JSON.stringify(summarizeModelRoutePolicyDriftWorkerRun(item))),
          ...listed.map((item) => formatModelRoutePolicyDriftWorkerRun(item))
        ].join("\n"),
        hasRequest: false
      };
    }
  }
];

async function runModelRouteDriftCycle(runStore: FileModelRoutePolicyDriftWorkerRunStore, input: DispatchCase) {
  const policies = new InMemoryModelRoutePolicyStore();
  const baseline = await policies.save(planModelRoutePolicyApplication({
    recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("vision-stable"), {
      routerId: "adaptive-model",
      maxFallbackRate: 0.2,
      learnedPolicyId: "learned-routing-v1"
    }),
    status: "accepted"
  }).createInput!);
  const current = await policies.save(planModelRoutePolicyApplication({
    recommendation: createModelRouteOptimizationRecommendation(routeTraceEvents("stable-text"), {
      routerId: "adaptive-model",
      maxFallbackRate: 0.2,
      learnedPolicyId: "learned-routing-v2"
    }),
    policyId: baseline.policyId,
    status: "promoted"
  }).createInput!);
  return runModelRoutePolicyDriftWorkerCycle({
    schedule: {
      id: "route-drift-origin",
      intervalMs: 60_000,
      policyRecordId: current.id,
      minObservedCalls: 3,
      maxFallbackRate: 0.2,
      minExpectedProviderSelectionRate: 0.75,
      requirePolicyIdMatch: true,
      dispatchAlerts: true,
      executeDispatch: !input.dryRun,
      sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL, ...sinkMetadata(input) }]
    },
    policies: [baseline, current],
    events: driftedRouteTraceEvents("unstable-text", "learned-routing-v2"),
    runStore,
    force: true,
    now: AT
  });
}

function routeTraceEvents(preferredProvider: string) {
  const traceId = `trace_alert_origin_${preferredProvider}`;
  const runId = `run_alert_origin_${preferredProvider}`;
  const turns: Array<{ readonly modalities: string[]; readonly candidates: string[]; readonly attempt: number; readonly failures: string[] }> = [
    { modalities: ["text"], candidates: ["cheap-text", preferredProvider], attempt: 2, failures: ["cheap-text: unavailable"] },
    { modalities: ["text"], candidates: ["cheap-text", preferredProvider], attempt: 2, failures: ["cheap-text: unavailable"] },
    { modalities: ["text", "image"], candidates: [preferredProvider], attempt: 1, failures: [] }
  ];
  return turns.flatMap((turn, index) => [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn: index,
      requiredModalities: turn.modalities
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn: index,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId: preferredProvider,
        policyId: "ordered",
        candidateProviderIds: turn.candidates,
        rankedProviderIds: turn.candidates,
        attempt: turn.attempt,
        fallbackFailures: turn.failures
      }
    })
  ]);
}

function driftedRouteTraceEvents(providerId: string, policyId: string) {
  const traceId = `trace_alert_origin_drifted_${providerId}`;
  const runId = `run_alert_origin_drifted_${providerId}`;
  return [0, 1, 2].flatMap((turn) => [
    traceEvent(traceId, runId, "model.requested", {
      model: "adaptive-model",
      providerId: "adaptive-model",
      turn,
      requiredModalities: ["text"]
    }),
    traceEvent(traceId, runId, "model.responded", {
      turn,
      hasToolCalls: false,
      hasHandoff: false,
      modelRouter: {
        routerId: "adaptive-model",
        providerId,
        policyId,
        candidateProviderIds: ["stable-text", providerId],
        rankedProviderIds: ["stable-text", providerId],
        attempt: 2,
        fallbackFailures: ["stable-text: timeout"]
      }
    })
  ]);
}

let dir = "";
let postedUrls: string[] = [];

function stubFetch(status: number): void {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    postedUrls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return new Response("{}", { status });
  }));
}

function expectNoHookToken(kind: AlertKind, label: string, text: string): void {
  expect(text, `${kind.name} ${label}`).not.toContain(PATH_TOKEN);
  expect(text, `${kind.name} ${label}`).not.toContain(QUERY_TOKEN);
  expect(text, `${kind.name} ${label}`).not.toContain("/services/");
  expect(text, `${kind.name} ${label}`).not.toContain("token=");
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-alert-origin-"));
  postedUrls = [];
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe.each(KINDS)("$name alert dispatch record destination", (kind) => {
  it("keeps the hook path token and query value out of the stored record and its alert history", async () => {
    stubFetch(200);
    const outcome = await kind.dispatch({ dir, dryRun: false });
    expect(outcome.record.status, kind.name).not.toBe("skipped");
    expectNoHookToken(kind, "record", JSON.stringify(outcome.record));
    expectNoHookToken(kind, "stored record", JSON.stringify(outcome.stored));
    expectNoHookToken(kind, "store file", outcome.storedText);
    expectNoHookToken(kind, "alert history", outcome.history);
  });

  it("stores the sink id with the hook scheme and host as the target", async () => {
    stubFetch(200);
    const outcome = await kind.dispatch({ dir, dryRun: false });
    for (const record of [outcome.record, outcome.stored]) {
      expect(record?.sinkId, kind.name).toBe(SINK_ID);
      expect(record?.target, kind.name).toBe(HOOK_ORIGIN);
      if (outcome.hasRequest) expect(record?.request?.["url"], kind.name).toBe(HOOK_ORIGIN);
    }
    expect(outcome.storedText, kind.name).toContain(HOOK_HOST);
    expect(outcome.history, kind.name).toContain(SINK_ID);
  });

  it("sends the alert to the full configured hook URL", async () => {
    stubFetch(200);
    await kind.dispatch({ dir, dryRun: false });
    expect(postedUrls, kind.name).toEqual([HOOK_URL]);
  });

  it("keeps the hook token out of a stored failed send record", async () => {
    stubFetch(503);
    const outcome = await kind.dispatch({ dir, dryRun: false });
    expect(outcome.record.status, kind.name).toBe("failed");
    expect(outcome.stored?.target, kind.name).toBe(HOOK_ORIGIN);
    expectNoHookToken(kind, "store file", outcome.storedText);
    expectNoHookToken(kind, "alert history", outcome.history);
    expect(postedUrls, kind.name).toEqual([HOOK_URL]);
  });

  it("keeps the hook token out of a stored dry run record", async () => {
    stubFetch(200);
    const outcome = await kind.dispatch({ dir, dryRun: true });
    expect(outcome.record.status, kind.name).toBe("dry_run");
    expect(outcome.stored?.target, kind.name).toBe(HOOK_ORIGIN);
    expectNoHookToken(kind, "store file", outcome.storedText);
    expectNoHookToken(kind, "alert history", outcome.history);
    expect(postedUrls, kind.name).toEqual([]);
  });

  it("sends to an http(s) hook beside an outbox path and writes no outbox entry with the hook token", async () => {
    stubFetch(200);
    const outboxPath = path.join(dir, "outbox", "alerts.jsonl");
    const outcome = await kind.dispatch({ dir, dryRun: false, outboxPath });
    expect(postedUrls, kind.name).toEqual([HOOK_URL]);
    expectNoHookToken(kind, "store file", outcome.storedText);
    const outbox = await readFile(outboxPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    expectNoHookToken(kind, "outbox", outbox);
  });
});
