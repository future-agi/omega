import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alertSinkUnconfigured,
  storedAlertDeliveryPlan,
  storedAlertSinkDestination
} from "./alert-http-post.js";
import {
  FileAppProofBundleDriftWorkerRunStore,
  FileModelRoutePolicyDriftWorkerRunStore,
  InMemoryEvalRegistry,
  InMemoryModelRoutePolicyStore,
  checkAgentDeploymentTarget,
  createAgentReleaseRecord,
  createModelRouteOptimizationRecommendation,
  deploymentTargetWithHealthCheck,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  dispatchModelRoutePolicyDriftAlertDeliveryPlan,
  planModelRoutePolicyApplication,
  runAgentReleaseDeploymentDriftSweep,
  runAppProofBundleDriftWorkerCycle,
  runModelRoutePolicyDriftWorkerCycle,
  traceEvent,
  type A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  type A2AAgentCardTrustProviderRotationAlertSink,
  type AgentDeploymentTarget,
  type AgentReleaseDeploymentDriftAlertDeliveryPlan,
  type AgentReleaseDeploymentDriftAlertSink,
  type AgentReleaseScorecardAlertDeliveryPlan,
  type AgentReleaseScorecardAlertSink,
  type AgentSpec,
  type AppProofBundleDriftAlertDeliveryPlan,
  type AppProofBundleDriftAlertSink,
  type JsonObject,
  type ModelRoutePolicyDriftAlertSink,
  type OmegaAppProofReleaseEvidence
} from "./index.js";

const T1 = "2026-11-30T00:00:00.000Z";
const T2 = "2026-11-30T00:00:10.000Z";
const SINK_ID = "ops-hook";

// Build URLs at runtime so no literal webhook URL, path token or query token sits in source.
const PATH_TOKEN = ["T", "0".repeat(4), "B", "7".repeat(6), "k".repeat(12)].join("");
const QUERY_TOKEN = ["qv", "4".repeat(8), "m".repeat(10)].join("");
const ROTATED_PATH_TOKEN = ["T", "2".repeat(4), "D", "8".repeat(6), "p".repeat(12)].join("");
const ROTATED_QUERY_TOKEN = ["qr", "9".repeat(8), "n".repeat(10)].join("");
const HOOK_HOST = ["hooks", "example", "test"].join(".");
const HOOK_ORIGIN = "https://" + HOOK_HOST;
const HOOK_URL = HOOK_ORIGIN + "/services/" + PATH_TOKEN + "?token=" + QUERY_TOKEN;
const CONFIGURED_URL = HOOK_ORIGIN + "/services/" + ROTATED_PATH_TOKEN + "?token=" + ROTATED_QUERY_TOKEN;

const UNCONFIGURED_ERROR =
  `Alert sink not configured: ${SINK_ID}; a stored plan keeps only the destination origin, so pass the configured sinks`;

interface DispatchRecordView {
  readonly sinkId: string;
  readonly status: string;
  readonly transport: string;
  readonly error?: string | undefined;
}

interface DispatchResultView {
  readonly records: readonly DispatchRecordView[];
  readonly summary: JsonObject;
}

interface DispatchInvocation {
  readonly stored: boolean;
  readonly dryRun: boolean;
  readonly sinks?: readonly { readonly id: string; readonly kind: "webhook"; readonly target: string }[] | undefined;
  readonly httpPost: (request: { readonly url: string }) => Promise<{ readonly ok: boolean; readonly status: number }>;
  readonly webhookSender?: (() => Promise<{ readonly ok: boolean; readonly transport: "custom" }>) | undefined;
}

interface DispatcherCase {
  readonly name: string;
  readonly notFoundError: string;
  dispatch(input: DispatchInvocation): Promise<DispatchResultView>;
}

function freshScorecardPlan(): AgentReleaseScorecardAlertDeliveryPlan {
  return {
    id: "scorecard_plan",
    generatedAt: T1,
    fingerprint: "scorecard_fp",
    historyId: "scorecard_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
    deliveries: [{
      id: "scorecard_delivery",
      sinkId: SINK_ID,
      sinkKind: "webhook",
      target: HOOK_URL,
      alertId: "scorecard_alert",
      alertKind: "multi_agent_regression",
      severity: "critical",
      releaseId: "candidate",
      baselineReleaseId: "baseline",
      agentId: "agent",
      environment: "production",
      title: "Scorecard regressed",
      message: "Scorecard regressed.",
      dedupeKey: "scorecard:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function freshDeploymentDriftPlan(): AgentReleaseDeploymentDriftAlertDeliveryPlan {
  return {
    id: "drift_plan",
    generatedAt: T1,
    fingerprint: "drift_fp",
    historyId: "drift_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
    deliveries: [{
      id: "drift_delivery",
      sinkId: SINK_ID,
      sinkKind: "webhook",
      target: HOOK_URL,
      alertId: "drift_alert",
      alertKind: "target_regression",
      severity: "critical",
      releaseId: "release",
      reportId: "drift_report",
      targetId: "api",
      agentId: "agent",
      environment: "production",
      title: "Target regressed",
      message: "Target regressed.",
      dedupeKey: "drift:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function freshAppProofDriftPlan(): AppProofBundleDriftAlertDeliveryPlan {
  return {
    id: "proof_plan",
    generatedAt: T1,
    fingerprint: "proof_fp",
    historyId: "proof_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
    deliveries: [{
      id: "proof_delivery",
      sinkId: SINK_ID,
      sinkKind: "webhook",
      target: HOOK_URL,
      alertId: "proof_alert",
      alertKind: "pass_regression",
      severity: "critical",
      bundleId: "bundle",
      baselineRecordId: "baseline_record",
      candidateRecordId: "candidate_record",
      title: "Proof regressed",
      message: "Proof regressed.",
      dedupeKey: "proof:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function freshA2ARotationPlan(): A2AAgentCardTrustProviderRotationAlertDeliveryPlan {
  return {
    id: "rotation_plan",
    generatedAt: T1,
    fingerprint: "rotation_fp",
    historyId: "rotation_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
    deliveries: [{
      id: "rotation_delivery",
      sinkId: SINK_ID,
      sinkKind: "webhook",
      target: HOOK_URL,
      alertId: "rotation_alert",
      alertCode: "rotation_not_ready",
      severity: "warning",
      title: "Rotation not ready",
      message: "Rotation not ready.",
      dedupeKey: "rotation:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

const DISPATCHERS: readonly DispatcherCase[] = [
  {
    name: "release scorecard",
    notFoundError: `Alert sink not found: ${SINK_ID}`,
    async dispatch(input) {
      const base = freshScorecardPlan();
      const plan = input.stored ? storedAlertDeliveryPlan(base) : base;
      return dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, {
        dryRun: input.dryRun,
        dispatchedAt: T1,
        httpPost: input.httpPost,
        ...(input.sinks !== undefined ? { sinks: input.sinks as readonly AgentReleaseScorecardAlertSink[] } : {}),
        ...(input.webhookSender !== undefined ? { senders: { webhook: input.webhookSender } } : {})
      });
    }
  },
  {
    name: "deployment drift",
    notFoundError: `Deployment drift alert sink not found: ${SINK_ID}`,
    async dispatch(input) {
      const base = freshDeploymentDriftPlan();
      const plan = input.stored ? storedAlertDeliveryPlan(base) : base;
      return dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(plan, {
        dryRun: input.dryRun,
        dispatchedAt: T1,
        httpPost: input.httpPost,
        ...(input.sinks !== undefined ? { sinks: input.sinks as readonly AgentReleaseDeploymentDriftAlertSink[] } : {}),
        ...(input.webhookSender !== undefined ? { senders: { webhook: input.webhookSender } } : {})
      });
    }
  },
  {
    name: "app proof drift",
    notFoundError: `App proof drift alert sink not found: ${SINK_ID}`,
    async dispatch(input) {
      const base = freshAppProofDriftPlan();
      const plan = input.stored ? storedAlertDeliveryPlan(base) : base;
      return dispatchAppProofBundleDriftAlertDeliveryPlan(plan, {
        dryRun: input.dryRun,
        dispatchedAt: T1,
        httpPost: input.httpPost,
        ...(input.sinks !== undefined ? { sinks: input.sinks as readonly AppProofBundleDriftAlertSink[] } : {}),
        ...(input.webhookSender !== undefined ? { senders: { webhook: input.webhookSender } } : {})
      });
    }
  },
  {
    name: "a2a trust rotation",
    notFoundError: `A2A trust rotation alert sink not found: ${SINK_ID}`,
    async dispatch(input) {
      const base = freshA2ARotationPlan();
      const plan = input.stored ? storedAlertDeliveryPlan(base) : base;
      return dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(plan, {
        dryRun: input.dryRun,
        dispatchedAt: T1,
        httpPost: input.httpPost,
        ...(input.sinks !== undefined ? { sinks: input.sinks as readonly A2AAgentCardTrustProviderRotationAlertSink[] } : {}),
        ...(input.webhookSender !== undefined ? { senders: { webhook: input.webhookSender } } : {})
      });
    }
  }
];

function proofEvidence(id: string, passed: boolean, stoppedEarly: boolean, score: number): OmegaAppProofReleaseEvidence {
  const passedCount = passed ? 1 : 0;
  const failedCount = passed ? 0 : 1;
  return {
    proof: {
      id: `proof_${id}`,
      kind: "omega_app_proof",
      passed,
      stoppedEarly,
      summary: {
        requestedEvalSuites: 1,
        requestedWorkflowEvalSuites: 1,
        requestedSimulations: 1,
        evalSuites: 1,
        passedEvalSuites: passedCount,
        failedEvalSuites: failedCount,
        evalCases: passedCount,
        passedEvalCases: passedCount,
        failedEvalCases: failedCount,
        workflowEvalSuites: 1,
        passedWorkflowEvalSuites: passedCount,
        failedWorkflowEvalSuites: failedCount,
        workflowEvalCases: passedCount,
        passedWorkflowEvalCases: passedCount,
        failedWorkflowEvalCases: failedCount,
        simulations: 1,
        passedSimulations: passedCount,
        failedSimulations: failedCount,
        simulationTurns: passedCount,
        passedSimulationTurns: passedCount,
        failedSimulationTurns: failedCount
      },
      evalResults: [{
        id: `eval_${id}`,
        passed,
        score,
        passedCases: passedCount,
        failedCases: failedCount,
        runIds: [`run_${id}`],
        traceIds: [`trace_${id}`]
      }],
      workflowEvalResults: [{
        id: `workflow_eval_${id}`,
        workflowId: `workflow_${id}`,
        passed,
        score,
        passedCases: passedCount,
        failedCases: failedCount,
        workflowRunIds: [`workflow_run_${id}`],
        traceIds: [`workflow_trace_${id}`]
      }],
      simulationResults: [{
        id: `sim_${id}`,
        passed,
        score,
        sessionId: `session_${id}`,
        passedTurns: passedCount,
        failedTurns: failedCount,
        runIds: [`sim_run_${id}`],
        traceIds: [`sim_trace_${id}`]
      }]
    },
    artifact: {
      id: `app_proof_${id}`,
      kind: "custom",
      uri: `omega://app-proofs/proof_${id}.json`,
      fingerprint: `fnv1a64:${id}`,
      metadata: { proofKind: "app" }
    },
    evalResults: [{
      id: `eval_${id}`,
      name: `Eval ${id}`,
      passed,
      score,
      passedCases: passedCount,
      failedCases: failedCount,
      caseResults: []
    }],
    workflowEvalResults: [{
      id: `workflow_eval_${id}`,
      workflowId: `workflow_${id}`,
      passed,
      score,
      passedCases: passedCount,
      failedCases: failedCount,
      caseResults: []
    }],
    simulationResults: [{
      id: `sim_${id}`,
      name: `Simulation ${id}`,
      passed,
      score,
      sessionId: `session_${id}`,
      passedTurns: passedCount,
      failedTurns: failedCount,
      turnResults: []
    }]
  };
}

function routeTraceEvents(preferredProvider: string) {
  const traceId = `trace_stored_sinks_${preferredProvider}`;
  const runId = `run_stored_sinks_${preferredProvider}`;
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
  const traceId = `trace_stored_sinks_drifted_${providerId}`;
  const runId = `run_stored_sinks_drifted_${providerId}`;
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

const deploymentTarget: AgentDeploymentTarget = {
  id: "local-server",
  kind: "local_server",
  status: "planned",
  endpoint: "http://127.0.0.1:8787/health",
  adapter: "omega-server"
};

const deploymentAgent: AgentSpec = {
  id: "stored_sinks_deployment_agent",
  name: "Stored Sinks Deployment Agent",
  instructions: "Return portable deployment evidence.",
  model: "echo",
  sandbox: { mode: "none" }
};

describe("alertSinkUnconfigured", () => {
  it("reports true only for a stored reduced sink without configured sinks", () => {
    const reducedWebhook = storedAlertSinkDestination({ id: SINK_ID, kind: "webhook", target: HOOK_URL });
    const reducedFile = storedAlertSinkDestination({ id: "file-sink", kind: "file", target: "/tmp/alerts.jsonl" });
    const consoleSink: AgentReleaseScorecardAlertSink = { id: "console", kind: "console" };
    const freshWebhook = { id: SINK_ID, kind: "webhook", target: HOOK_URL };

    expect(alertSinkUnconfigured(reducedWebhook, undefined)).toBe(true);
    expect(alertSinkUnconfigured(reducedWebhook, [])).toBe(false);
    expect(alertSinkUnconfigured(reducedWebhook, [freshWebhook])).toBe(false);
    expect(alertSinkUnconfigured(freshWebhook, undefined)).toBe(false);
    expect(alertSinkUnconfigured(reducedFile, undefined)).toBe(false);
    expect(alertSinkUnconfigured(consoleSink, undefined)).toBe(false);
    expect(alertSinkUnconfigured(undefined, undefined)).toBe(false);
  });
});

describe.each(DISPATCHERS)("$name stored plan sink configuration", (dispatcher) => {
  it("skips a stored plan dispatched without configured sinks and leaves the HTTP stub uncalled", async () => {
    const postedUrls: string[] = [];
    const httpPost = vi.fn(async (request: { readonly url: string }) => {
      postedUrls.push(request.url);
      return { ok: true, status: 202 };
    });

    const result = await dispatcher.dispatch({ stored: true, dryRun: false, httpPost });

    expect(httpPost).not.toHaveBeenCalled();
    expect(postedUrls).toEqual([]);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      sinkId: SINK_ID,
      status: "skipped",
      transport: "custom",
      error: UNCONFIGURED_ERROR
    });
    expect(result.summary).toMatchObject({ attempts: 1, skipped: 1, delivered: 0, failed: 0 });
  });

  it("a stored plan without configured sinks still reaches the custom sender for its kind", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const webhookSender = vi.fn(async () => ({ ok: true, transport: "custom" as const }));

    const liveResult = await dispatcher.dispatch({ stored: true, dryRun: false, httpPost, webhookSender });
    expect(webhookSender).toHaveBeenCalledTimes(1);
    expect(httpPost).not.toHaveBeenCalled();
    expect(liveResult.records).toHaveLength(1);
    expect(liveResult.records[0]).toMatchObject({ sinkId: SINK_ID, status: "delivered", transport: "custom" });
    expect(liveResult.records[0]?.error).toBeUndefined();
    expect(liveResult.summary).toMatchObject({ attempts: 1, delivered: 1, failed: 0, skipped: 0, dryRun: 0, dryRunMode: false });

    const dryResult = await dispatcher.dispatch({ stored: true, dryRun: true, httpPost, webhookSender });
    expect(webhookSender).toHaveBeenCalledTimes(1);
    expect(httpPost).not.toHaveBeenCalled();
    expect(dryResult.records).toHaveLength(1);
    expect(dryResult.records[0]).toMatchObject({ sinkId: SINK_ID, status: "dry_run", transport: "dry_run" });
    expect(dryResult.records[0]?.error).toBeUndefined();
    expect(dryResult.summary).toMatchObject({ attempts: 1, delivered: 0, failed: 0, skipped: 0, dryRun: 1, dryRunMode: true });
  });

  it("delivers a stored plan to the full configured URL when options.sinks is passed", async () => {
    const postedUrls: string[] = [];
    const httpPost = vi.fn(async (request: { readonly url: string }) => {
      postedUrls.push(request.url);
      return { ok: true, status: 202 };
    });

    const result = await dispatcher.dispatch({
      stored: true,
      dryRun: false,
      httpPost,
      sinks: [{ id: SINK_ID, kind: "webhook", target: CONFIGURED_URL }]
    });

    expect(httpPost).toHaveBeenCalledTimes(1);
    expect(postedUrls).toEqual([CONFIGURED_URL]);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      sinkId: SINK_ID,
      status: "delivered",
      transport: "http"
    });
    expect(result.records[0]?.error).toBeUndefined();
  });

  it("delivers a fresh plan with full targets without options.sinks", async () => {
    const postedUrls: string[] = [];
    const httpPost = vi.fn(async (request: { readonly url: string }) => {
      postedUrls.push(request.url);
      return { ok: true, status: 202 };
    });

    const result = await dispatcher.dispatch({ stored: false, dryRun: false, httpPost });

    expect(httpPost).toHaveBeenCalledTimes(1);
    expect(postedUrls).toEqual([HOOK_URL]);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      sinkId: SINK_ID,
      status: "delivered",
      transport: "http"
    });
  });

  it("keeps the sink-not-found diagnostic when configured sinks exclude the delivery sink id", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const result = await dispatcher.dispatch({ stored: true, dryRun: false, httpPost, sinks: [] });

    expect(httpPost).not.toHaveBeenCalled();
    expect(result.records[0]).toMatchObject({
      sinkId: SINK_ID,
      status: "skipped",
      error: dispatcher.notFoundError
    });
  });
});

describe("stored delivery plan worker and sweep re-dispatch", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-stored-plan-sinks-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reaches the stub with the full URL on an app proof drift worker cycle with configured sinks", async () => {
    const registry = new InMemoryEvalRegistry();
    for (const [id, passed, stoppedEarly, score] of [["baseline", true, false, 1], ["regressed", false, true, 0.25]] as const) {
      await registry.saveAppProofBundle({
        bundleId: "stored-sinks-proof-bundle",
        agentId: "stored-sinks-agent",
        workflowId: "stored-sinks-flow",
        releaseId: "release-stored-sinks",
        tags: ["release", "proof"],
        evidence: proofEvidence(id, passed, stoppedEarly, score)
      });
    }
    const records = await registry.listAppProofBundles({ bundleId: "stored-sinks-proof-bundle" });
    const runStorePath = path.join(dir, "app-proof-drift-runs.json");
    const runStore = new FileAppProofBundleDriftWorkerRunStore(runStorePath);

    const firstRun = await runAppProofBundleDriftWorkerCycle({
      schedule: {
        id: "proof-drift-stored-sinks",
        intervalMs: 60_000,
        agentId: "stored-sinks-agent",
        historyLimit: 10,
        minSeverity: "warning",
        sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
        dispatchAlerts: true,
        executeDispatch: true,
        retryLimit: 1,
        retryBackoffMs: 5_000
      },
      records,
      now: T1,
      runStore,
      httpPost: async () => ({ ok: false, status: 503 })
    });
    expect(firstRun.status).toBe("dispatch_failed");

    const storedRuns = await new FileAppProofBundleDriftWorkerRunStore(runStorePath).listRuns();
    expect(storedRuns).toHaveLength(1);
    const storedPlan = storedRuns[0]?.deliveryPlan;
    expect(storedPlan).toBeDefined();
    expect(storedPlan?.sinks[0]?.target).toBeUndefined();
    expect(storedPlan?.sinks[0]?.destination).toBe(HOOK_ORIGIN);

    const configuredSinks: readonly AppProofBundleDriftAlertSink[] = [
      { id: SINK_ID, kind: "webhook", target: CONFIGURED_URL }
    ];
    const retryUrls: string[] = [];
    const retryRun = await runAppProofBundleDriftWorkerCycle({
      schedule: {
        id: "proof-drift-stored-sinks",
        intervalMs: 60_000,
        agentId: "stored-sinks-agent",
        historyLimit: 10,
        minSeverity: "warning",
        sinks: configuredSinks,
        dispatchAlerts: true,
        executeDispatch: true,
        retryLimit: 1,
        retryBackoffMs: 5_000
      },
      records,
      now: T2,
      runStore,
      httpPost: async (request) => {
        retryUrls.push(request.url);
        return { ok: true, status: 202 };
      }
    });

    expect(retryRun.due.reason).toBe("retry");
    expect(retryUrls.length).toBeGreaterThan(0);
    expect([...new Set(retryUrls)]).toEqual([CONFIGURED_URL]);
    expect(retryRun.dispatchResult?.records[0]?.status).toBe("delivered");

    if (storedPlan === undefined) throw new Error("Expected stored app proof delivery plan.");
    const replayUrls: string[] = [];
    const replayed = await dispatchAppProofBundleDriftAlertDeliveryPlan(storedPlan, {
      dryRun: false,
      dispatchedAt: T2,
      sinks: configuredSinks,
      httpPost: async (request) => {
        replayUrls.push(request.url);
        return { ok: true, status: 202 };
      }
    });
    expect(replayUrls.length).toBeGreaterThan(0);
    expect([...new Set(replayUrls)]).toEqual([CONFIGURED_URL]);
    expect(replayed.records[0]?.status).toBe("delivered");
  });

  it("reaches the stub with the full URL on a model route drift worker cycle with configured sinks", async () => {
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
    const events = driftedRouteTraceEvents("unstable-text", "learned-routing-v2");
    const runStorePath = path.join(dir, "model-route-drift-runs.json");
    const runStore = new FileModelRoutePolicyDriftWorkerRunStore(runStorePath);

    const firstRun = await runModelRoutePolicyDriftWorkerCycle({
      schedule: {
        id: "route-drift-stored-sinks",
        intervalMs: 60_000,
        policyRecordId: current.id,
        minObservedCalls: 3,
        maxFallbackRate: 0.2,
        minExpectedProviderSelectionRate: 0.75,
        requirePolicyIdMatch: true,
        dispatchAlerts: true,
        executeDispatch: true,
        retryLimit: 1,
        retryBackoffMs: 5_000,
        sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }]
      },
      policies: [baseline, current],
      events,
      runStore,
      now: T1,
      dispatch: {
        httpPost: async () => ({ ok: false, status: 503 })
      }
    });
    expect(firstRun.status).toBe("dispatch_failed");

    const storedRuns = await new FileModelRoutePolicyDriftWorkerRunStore(runStorePath).listRuns();
    expect(storedRuns).toHaveLength(1);
    const storedPlan = storedRuns[0]?.deliveryPlan;
    expect(storedPlan).toBeDefined();
    expect(storedPlan?.sinks[0]?.target).toBeUndefined();
    expect(storedPlan?.sinks[0]?.destination).toBe(HOOK_ORIGIN);

    const configuredSinks: readonly ModelRoutePolicyDriftAlertSink[] = [
      { id: SINK_ID, kind: "webhook", target: CONFIGURED_URL }
    ];
    const retryUrls: string[] = [];
    const retryRun = await runModelRoutePolicyDriftWorkerCycle({
      schedule: {
        id: "route-drift-stored-sinks",
        intervalMs: 60_000,
        policyRecordId: current.id,
        minObservedCalls: 3,
        maxFallbackRate: 0.2,
        minExpectedProviderSelectionRate: 0.75,
        requirePolicyIdMatch: true,
        dispatchAlerts: true,
        executeDispatch: true,
        retryLimit: 1,
        retryBackoffMs: 5_000,
        sinks: configuredSinks
      },
      policies: [baseline, current],
      events,
      runStore,
      now: T2,
      dispatch: {
        httpPost: async (request) => {
          retryUrls.push(request.url);
          return { ok: true, status: 202 };
        }
      }
    });

    expect(retryRun.due.reason).toBe("retry");
    expect(retryUrls).toEqual([CONFIGURED_URL]);
    expect(retryRun.dispatchResult?.status).toBe("sent");

    if (storedPlan === undefined) throw new Error("Expected stored model route delivery plan.");
    const replayUrls: string[] = [];
    const replayed = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(storedPlan, {
      execute: true,
      now: T2,
      sinks: configuredSinks,
      httpPost: async (request) => {
        replayUrls.push(request.url);
        return { ok: true, status: 202 };
      }
    });
    expect(replayUrls).toEqual([CONFIGURED_URL]);
    expect(replayed.status).toBe("sent");
  });

  it("marks a deployment drift sweep stored plan as unconfigured without sinks and delivers with configured sinks", async () => {
    const pinnedHealth = await checkAgentDeploymentTarget(deploymentTarget, {
      checkedAt: "2026-11-29T23:00:00.000Z",
      fetch: async () => new Response("ready", { status: 200 })
    });
    const release = createAgentReleaseRecord({
      agent: deploymentAgent,
      policy: {
        id: "stored-sinks-deployment-release",
        requireContract: false,
        requireContractPolicy: false,
        requirePromptVersion: false,
        requireFrameworkCheck: false,
        requireEvalPass: false,
        requireDeploymentTarget: true,
        allowWarnings: false
      },
      deploymentTargets: [deploymentTargetWithHealthCheck(deploymentTarget, pinnedHealth)]
    }, { createdAt: "2026-11-29T23:01:00.000Z" });
    const sweep = await runAgentReleaseDeploymentDriftSweep([release], {
      generatedAt: T1,
      statuses: [release.status],
      sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
      fetch: async () => new Response("down", { status: 503 })
    });

    const unconfiguredPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const skipped = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(sweep.deliveryPlan, {
      dryRun: false,
      dispatchedAt: T2,
      httpPost: unconfiguredPost
    });
    expect(unconfiguredPost).not.toHaveBeenCalled();
    expect(skipped.records[0]).toMatchObject({ status: "skipped", error: UNCONFIGURED_ERROR });

    const deliveredUrls: string[] = [];
    const delivered = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(sweep.deliveryPlan, {
      dryRun: false,
      dispatchedAt: T2,
      sinks: [{ id: SINK_ID, kind: "webhook", target: CONFIGURED_URL }],
      httpPost: async (request) => {
        deliveredUrls.push(request.url);
        return { ok: true, status: 202 };
      }
    });
    expect(deliveredUrls.length).toBeGreaterThan(0);
    expect([...new Set(deliveredUrls)]).toEqual([CONFIGURED_URL]);
    expect(delivered.records[0]?.status).toBe("delivered");
  });
});
