import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedAlertDeliveryPlan } from "./alert-http-post.js";
import {
  FileAppProofBundleDriftWorkerRunStore,
  FileModelRoutePolicyDriftWorkerRunStore,
  InMemoryEvalRegistry,
  InMemoryModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  dispatchModelRoutePolicyDriftAlertDeliveryPlan,
  planModelRoutePolicyApplication,
  runAppProofBundleDriftWorkerCycle,
  runModelRoutePolicyDriftWorkerCycle,
  traceEvent,
  type A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  type AgentReleaseDeploymentDriftAlertDeliveryPlan,
  type AgentReleaseScorecardAlertDeliveryPlan,
  type AppProofBundleDriftAlertDeliveryPlan,
  type AppProofBundleDriftAlertSink,
  type JsonObject,
  type ModelRoutePolicyDriftAlertDeliveryPlan,
  type ModelRoutePolicyDriftAlertSink,
  type OmegaAppProofReleaseEvidence
} from "./index.js";

const T1 = "2026-11-30T00:00:00.000Z";
const SINK_ID = "ops-hook";

// Build URLs at runtime so no literal webhook URL, path token or query token sits in source.
const PATH_TOKEN = ["T", "1".repeat(4), "C", "3".repeat(6), "h".repeat(12)].join("");
const QUERY_TOKEN = ["qk", "5".repeat(8), "w".repeat(10)].join("");
const OTHER_PATH_TOKEN = ["T", "6".repeat(4), "E", "9".repeat(6), "r".repeat(12)].join("");
const OTHER_QUERY_TOKEN = ["qz", "2".repeat(8), "y".repeat(10)].join("");
const HOOK_HOST = ["hooks", "example", "test"].join(".");
const HOOK_ORIGIN = "https://" + HOOK_HOST;
const HOOK_URL = HOOK_ORIGIN + "/services/" + PATH_TOKEN + "?token=" + QUERY_TOKEN;
const OTHER_URL = HOOK_ORIGIN + "/services/" + OTHER_PATH_TOKEN + "?token=" + OTHER_QUERY_TOKEN;

const UNCONFIGURED_ERROR =
  `Alert sink not configured: ${SINK_ID}; a stored plan keeps only the destination origin, so pass the configured sinks`;
const MODEL_ROUTE_UNCONFIGURED_ERROR =
  `Model route drift alert sink not configured: ${SINK_ID}; a stored plan keeps only the destination origin, so pass the configured sinks`;

type StoredSinkKind = "console" | "webhook" | "team_chat" | "email" | "ticket" | "file" | "custom";

interface StoredSinkInput {
  readonly kind: StoredSinkKind;
  readonly target?: string | undefined;
  readonly metadata?: JsonObject | undefined;
}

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

interface KindDispatchInvocation {
  readonly sink: StoredSinkInput;
  readonly dryRun: boolean;
  readonly httpPost: (request: { readonly url: string }) => Promise<{ readonly ok: boolean; readonly status: number }>;
  readonly consoleWriter?: ((delivery: unknown) => Promise<void> | void) | undefined;
  readonly webhookSender?: (() => Promise<{ readonly ok: boolean; readonly transport: "custom" }>) | undefined;
  readonly emailSender?: (() => Promise<{ readonly ok: boolean; readonly transport: "custom" }>) | undefined;
}

interface KindDispatcherCase {
  readonly name: string;
  dispatch(input: KindDispatchInvocation): Promise<DispatchResultView>;
}

function sinkFields(sink: StoredSinkInput) {
  return {
    ...(sink.target !== undefined ? { target: sink.target } : {}),
    ...(sink.metadata !== undefined ? { metadata: sink.metadata } : {})
  };
}

function deliveryTarget(sink: StoredSinkInput) {
  return sink.target !== undefined ? { target: sink.target } : {};
}

function scorecardPlan(sink: StoredSinkInput): AgentReleaseScorecardAlertDeliveryPlan {
  return {
    id: "kinds_scorecard_plan",
    generatedAt: T1,
    fingerprint: "kinds_scorecard_fp",
    historyId: "kinds_scorecard_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: sink.kind, ...sinkFields(sink) }],
    deliveries: [{
      id: "kinds_scorecard_delivery",
      sinkId: SINK_ID,
      sinkKind: sink.kind,
      ...deliveryTarget(sink),
      alertId: "kinds_scorecard_alert",
      alertKind: "multi_agent_regression",
      severity: "critical",
      releaseId: "candidate",
      baselineReleaseId: "baseline",
      agentId: "agent",
      environment: "production",
      title: "Scorecard regressed",
      message: "Scorecard regressed.",
      dedupeKey: "kinds-scorecard:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function deploymentDriftPlan(sink: StoredSinkInput): AgentReleaseDeploymentDriftAlertDeliveryPlan {
  return {
    id: "kinds_drift_plan",
    generatedAt: T1,
    fingerprint: "kinds_drift_fp",
    historyId: "kinds_drift_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: sink.kind, ...sinkFields(sink) }],
    deliveries: [{
      id: "kinds_drift_delivery",
      sinkId: SINK_ID,
      sinkKind: sink.kind,
      ...deliveryTarget(sink),
      alertId: "kinds_drift_alert",
      alertKind: "target_regression",
      severity: "critical",
      releaseId: "release",
      reportId: "drift_report",
      targetId: "api",
      agentId: "agent",
      environment: "production",
      title: "Target regressed",
      message: "Target regressed.",
      dedupeKey: "kinds-drift:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function appProofDriftPlan(sink: StoredSinkInput): AppProofBundleDriftAlertDeliveryPlan {
  return {
    id: "kinds_proof_plan",
    generatedAt: T1,
    fingerprint: "kinds_proof_fp",
    historyId: "kinds_proof_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: sink.kind, ...sinkFields(sink) }],
    deliveries: [{
      id: "kinds_proof_delivery",
      sinkId: SINK_ID,
      sinkKind: sink.kind,
      ...deliveryTarget(sink),
      alertId: "kinds_proof_alert",
      alertKind: "pass_regression",
      severity: "critical",
      bundleId: "bundle",
      baselineRecordId: "baseline_record",
      candidateRecordId: "candidate_record",
      title: "Proof regressed",
      message: "Proof regressed.",
      dedupeKey: "kinds-proof:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function a2aRotationPlan(sink: StoredSinkInput): A2AAgentCardTrustProviderRotationAlertDeliveryPlan {
  return {
    id: "kinds_rotation_plan",
    generatedAt: T1,
    fingerprint: "kinds_rotation_fp",
    historyId: "kinds_rotation_history",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: sink.kind, ...sinkFields(sink) }],
    deliveries: [{
      id: "kinds_rotation_delivery",
      sinkId: SINK_ID,
      sinkKind: sink.kind,
      ...deliveryTarget(sink),
      alertId: "kinds_rotation_alert",
      alertCode: "rotation_not_ready",
      severity: "warning",
      title: "Rotation not ready",
      message: "Rotation not ready.",
      dedupeKey: "kinds-rotation:ops",
      cadence: "manual",
      createdAt: T1
    }],
    suppressions: [],
    summary: {}
  };
}

function dispatchOptions(input: KindDispatchInvocation) {
  return {
    dryRun: input.dryRun,
    dispatchedAt: T1,
    httpPost: input.httpPost,
    ...(input.consoleWriter !== undefined ? { consoleWriter: input.consoleWriter } : {}),
    ...(input.webhookSender !== undefined || input.emailSender !== undefined
      ? { senders: { ...(input.webhookSender !== undefined ? { webhook: input.webhookSender } : {}), ...(input.emailSender !== undefined ? { email: input.emailSender } : {}) } }
      : {})
  };
}

const KIND_DISPATCHERS: readonly KindDispatcherCase[] = [
  {
    name: "release scorecard",
    async dispatch(input) {
      return dispatchAgentReleaseScorecardAlertDeliveryPlan(storedAlertDeliveryPlan(scorecardPlan(input.sink)), dispatchOptions(input));
    }
  },
  {
    name: "deployment drift",
    async dispatch(input) {
      return dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(storedAlertDeliveryPlan(deploymentDriftPlan(input.sink)), dispatchOptions(input));
    }
  },
  {
    name: "app proof drift",
    async dispatch(input) {
      return dispatchAppProofBundleDriftAlertDeliveryPlan(storedAlertDeliveryPlan(appProofDriftPlan(input.sink)), dispatchOptions(input));
    }
  },
  {
    name: "a2a trust rotation",
    async dispatch(input) {
      return dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(storedAlertDeliveryPlan(a2aRotationPlan(input.sink)), dispatchOptions(input));
    }
  }
];

async function readJsonLines(file: string): Promise<JsonObject[]> {
  const text = await readFile(file, "utf8");
  return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as JsonObject);
}

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-stored-plan-sink-kinds-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe.each(KIND_DISPATCHERS)("$name stored plan sent without configured sinks, by sink kind", (dispatcher) => {
  it("delivers to a console sink whose stored record keeps a destination", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const consoleWriter = vi.fn();

    const result = await dispatcher.dispatch({ sink: { kind: "console", target: "stdout" }, dryRun: false, httpPost, consoleWriter });

    expect(httpPost).not.toHaveBeenCalled();
    expect(consoleWriter).toHaveBeenCalledTimes(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ sinkId: SINK_ID, status: "delivered", transport: "console" });
    expect(result.records[0]?.error).toBeUndefined();
  });

  it("writes a webhook sink with metadata.outboxPath to the outbox", async () => {
    const outboxPath = path.join(dir, "outbox.jsonl");
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const result = await dispatcher.dispatch({
      sink: { kind: "webhook", target: HOOK_URL, metadata: { outboxPath } },
      dryRun: false,
      httpPost
    });

    expect(httpPost).not.toHaveBeenCalled();
    expect(result.records[0]).toMatchObject({ sinkId: SINK_ID, status: "delivered", transport: "outbox" });
    const entries = await readJsonLines(outboxPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sinkId: SINK_ID });
  });

  it("calls senders.webhook for a webhook sink, and records a dry run for it", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const webhookSender = vi.fn(async () => ({ ok: true, transport: "custom" as const }));

    const liveResult = await dispatcher.dispatch({ sink: { kind: "webhook", target: HOOK_URL }, dryRun: false, httpPost, webhookSender });
    expect(webhookSender).toHaveBeenCalledTimes(1);
    expect(httpPost).not.toHaveBeenCalled();
    expect(liveResult.records[0]).toMatchObject({ sinkId: SINK_ID, status: "delivered", transport: "custom" });

    const dryResult = await dispatcher.dispatch({ sink: { kind: "webhook", target: HOOK_URL }, dryRun: true, httpPost, webhookSender });
    expect(webhookSender).toHaveBeenCalledTimes(1);
    expect(dryResult.records[0]).toMatchObject({ sinkId: SINK_ID, status: "dry_run", transport: "dry_run" });
  });

  it("skips a webhook sink with no outbox path or custom sender as not configured, live and dry run", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const liveResult = await dispatcher.dispatch({ sink: { kind: "webhook", target: HOOK_URL }, dryRun: false, httpPost });
    expect(httpPost).not.toHaveBeenCalled();
    expect(liveResult.records[0]).toMatchObject({ sinkId: SINK_ID, status: "skipped", error: UNCONFIGURED_ERROR });

    const dryResult = await dispatcher.dispatch({ sink: { kind: "webhook", target: HOOK_URL }, dryRun: true, httpPost });
    expect(dryResult.records[0]).toMatchObject({ sinkId: SINK_ID, status: "skipped", error: UNCONFIGURED_ERROR });
    expect(dryResult.summary).toMatchObject({ attempts: 1, skipped: 1, dryRun: 0 });
  });

  it.each(["team_chat", "email", "ticket"] as const)("skips a %s sink with no outbox path or custom sender as not configured", async (kind) => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const result = await dispatcher.dispatch({ sink: { kind, target: HOOK_URL }, dryRun: false, httpPost });

    expect(httpPost).not.toHaveBeenCalled();
    expect(result.records[0]).toMatchObject({ sinkId: SINK_ID, status: "skipped", error: UNCONFIGURED_ERROR });
  });

  it("skips a webhook sink as not configured when the only custom sender is for another kind", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const emailSender = vi.fn(async () => ({ ok: true, transport: "custom" as const }));

    const result = await dispatcher.dispatch({ sink: { kind: "webhook", target: HOOK_URL }, dryRun: false, httpPost, emailSender });

    expect(emailSender).not.toHaveBeenCalled();
    expect(httpPost).not.toHaveBeenCalled();
    expect(result.records[0]).toMatchObject({ sinkId: SINK_ID, status: "skipped", error: UNCONFIGURED_ERROR });
  });

  it("writes a file sink to its stored path", async () => {
    const filePath = path.join(dir, "file-sink.jsonl");
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const result = await dispatcher.dispatch({ sink: { kind: "file", target: filePath }, dryRun: false, httpPost });

    expect(httpPost).not.toHaveBeenCalled();
    expect(result.records[0]).toMatchObject({ sinkId: SINK_ID, status: "delivered", transport: "file" });
    expect(await readJsonLines(filePath)).toHaveLength(1);
  });

  it("does not flag a custom sink as not configured", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const result = await dispatcher.dispatch({ sink: { kind: "custom", target: HOOK_URL }, dryRun: false, httpPost });

    expect(httpPost).not.toHaveBeenCalled();
    expect(result.records[0]?.error).not.toBe(UNCONFIGURED_ERROR);
    expect(result.records[0]?.error ?? "").not.toContain("Alert sink not configured");
  });
});

function modelRoutePlan(sink: { readonly kind: "console" | "webhook" | "ticket"; readonly target?: string; readonly metadata?: JsonObject }): ModelRoutePolicyDriftAlertDeliveryPlan {
  return {
    id: "kinds_route_plan",
    generatedAt: T1,
    fingerprint: "kinds_route_fp",
    scheduleId: "kinds-route",
    cadence: "manual",
    sinks: [{ id: SINK_ID, kind: sink.kind, ...(sink.target !== undefined ? { target: sink.target } : {}), ...(sink.metadata !== undefined ? { metadata: sink.metadata } : {}) }],
    alerts: [],
    deliveries: [{
      id: "kinds_route_delivery",
      sinkId: SINK_ID,
      sinkKind: sink.kind,
      ...(sink.target !== undefined ? { target: sink.target } : {}),
      alertId: "kinds_route_alert",
      severity: "critical",
      status: "drifted",
      policyRecordId: "policy_record",
      policyId: "policy",
      routerId: "router",
      title: "Model route drift: drifted",
      message: "Route drifted.",
      dedupeKey: "kinds-route:ops",
      cadence: "manual",
      createdAt: T1,
      metadata: { comparisonId: "comparison", ...(sink.metadata ?? {}) }
    }],
    suppressions: [],
    summary: {}
  } as unknown as ModelRoutePolicyDriftAlertDeliveryPlan;
}

describe("model route drift stored delivery sent without configured sinks", () => {
  it("skips a stored webhook delivery as not configured, and reaches the full URL with options.sinks", async () => {
    const stored = storedAlertDeliveryPlan(modelRoutePlan({ kind: "webhook", target: HOOK_URL }));
    expect(stored.deliveries[0]?.target).toBeUndefined();
    expect(stored.deliveries[0]?.destination).toBe(HOOK_ORIGIN);

    const unconfiguredPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const skipped = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(stored, { execute: true, now: T1, httpPost: unconfiguredPost });
    expect(unconfiguredPost).not.toHaveBeenCalled();
    expect(skipped.records[0]).toMatchObject({ sinkId: SINK_ID, status: "skipped", error: MODEL_ROUTE_UNCONFIGURED_ERROR });
    expect(skipped.status).toBe("skipped");

    const postedUrls: string[] = [];
    const configuredSinks: readonly ModelRoutePolicyDriftAlertSink[] = [{ id: SINK_ID, kind: "webhook", target: OTHER_URL }];
    const sent = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(stored, {
      execute: true,
      now: T1,
      sinks: configuredSinks,
      httpPost: async (request) => {
        postedUrls.push(request.url);
        return { ok: true, status: 202 };
      }
    });
    expect(postedUrls).toEqual([OTHER_URL]);
    expect(sent.status).toBe("sent");
  });

  it("skips a stored ticket delivery as not configured", async () => {
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));
    const skipped = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(
      storedAlertDeliveryPlan(modelRoutePlan({ kind: "ticket", target: HOOK_URL })),
      { execute: true, now: T1, httpPost }
    );
    expect(httpPost).not.toHaveBeenCalled();
    expect(skipped.records[0]).toMatchObject({ sinkId: SINK_ID, status: "skipped", error: MODEL_ROUTE_UNCONFIGURED_ERROR });
  });

  it("sends a stored console delivery that keeps a destination without options.sinks", async () => {
    const consoleWriter = vi.fn();
    const sent = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(
      storedAlertDeliveryPlan(modelRoutePlan({ kind: "console", target: "stdout" })),
      { execute: true, now: T1, consoleWriter }
    );
    expect(consoleWriter).toHaveBeenCalledTimes(1);
    expect(sent.records[0]).toMatchObject({ sinkId: SINK_ID, status: "sent" });
  });

  it("sends a stored webhook delivery to metadata.outboxPath or senders.webhook without options.sinks", async () => {
    const outboxPath = path.join(dir, "route-outbox.jsonl");
    const httpPost = vi.fn(async () => ({ ok: true, status: 202 }));

    const outboxed = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(
      storedAlertDeliveryPlan(modelRoutePlan({ kind: "webhook", target: HOOK_URL, metadata: { outboxPath } })),
      { execute: true, now: T1, httpPost }
    );
    expect(httpPost).not.toHaveBeenCalled();
    expect(outboxed.records[0]).toMatchObject({ sinkId: SINK_ID, status: "sent" });
    expect(await readJsonLines(outboxPath)).toHaveLength(1);

    const webhook = vi.fn(async () => ({ ok: true }));
    const viaSender = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(
      storedAlertDeliveryPlan(modelRoutePlan({ kind: "webhook", target: HOOK_URL })),
      { execute: true, now: T1, httpPost, senders: { webhook } }
    );
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(httpPost).not.toHaveBeenCalled();
    expect(viaSender.records[0]).toMatchObject({ sinkId: SINK_ID, status: "sent" });
  });
});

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

async function appProofRecords() {
  const registry = new InMemoryEvalRegistry();
  for (const [id, passed, stoppedEarly, score] of [["baseline", true, false, 1], ["regressed", false, true, 0.25]] as const) {
    await registry.saveAppProofBundle({
      bundleId: "kinds-proof-bundle",
      agentId: "kinds-agent",
      workflowId: "kinds-flow",
      releaseId: "release-kinds",
      tags: ["release", "proof"],
      evidence: proofEvidence(id, passed, stoppedEarly, score)
    });
  }
  return registry.listAppProofBundles({ bundleId: "kinds-proof-bundle" });
}

async function runAppProofCycle(sinks: readonly AppProofBundleDriftAlertSink[]) {
  const records = await appProofRecords();
  const postedUrls: string[] = [];
  const run = await runAppProofBundleDriftWorkerCycle({
    schedule: {
      id: "proof-drift-kinds",
      intervalMs: 60_000,
      agentId: "kinds-agent",
      historyLimit: 10,
      minSeverity: "warning",
      sinks,
      dispatchAlerts: true,
      executeDispatch: true
    },
    records,
    now: T1,
    runStore: new FileAppProofBundleDriftWorkerRunStore(path.join(dir, "app-proof-drift-runs.json")),
    httpPost: async (request) => {
      postedUrls.push(request.url);
      return { ok: true, status: 202 };
    }
  });
  return { run, postedUrls };
}

async function runModelRouteCycle(sinks: readonly ModelRoutePolicyDriftAlertSink[]) {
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
  const postedUrls: string[] = [];
  const run = await runModelRoutePolicyDriftWorkerCycle({
    schedule: {
      id: "route-drift-kinds",
      intervalMs: 60_000,
      policyRecordId: current.id,
      minObservedCalls: 3,
      maxFallbackRate: 0.2,
      minExpectedProviderSelectionRate: 0.75,
      requirePolicyIdMatch: true,
      dispatchAlerts: true,
      executeDispatch: true,
      sinks
    },
    policies: [baseline, current],
    events: driftedRouteTraceEvents("unstable-text", "learned-routing-v2"),
    runStore: new FileModelRoutePolicyDriftWorkerRunStore(path.join(dir, "model-route-drift-runs.json")),
    now: T1,
    dispatch: {
      httpPost: async (request) => {
        postedUrls.push(request.url);
        return { ok: true, status: 202 };
      }
    }
  });
  return { run, postedUrls };
}

describe("worker cycles with empty or repeated sink ids", () => {
  it("delivers an app proof drift worker cycle with an empty sink id to that sink's URL", async () => {
    const { run, postedUrls } = await runAppProofCycle([{ id: "", kind: "webhook", target: HOOK_URL }]);

    expect(postedUrls.length).toBeGreaterThan(0);
    expect([...new Set(postedUrls)]).toEqual([HOOK_URL]);
    const records = run.dispatchResult?.records ?? [];
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => record.status === "delivered" && record.sinkId === "sink_1")).toBe(true);
  });

  it("delivers an app proof drift worker cycle with a repeated sink id to each sink's own URL", async () => {
    const { run, postedUrls } = await runAppProofCycle([
      { id: SINK_ID, kind: "webhook", target: HOOK_URL },
      { id: SINK_ID, kind: "webhook", target: OTHER_URL }
    ]);

    expect([...new Set(postedUrls)].sort()).toEqual([HOOK_URL, OTHER_URL].sort());
    expect(postedUrls.filter((url) => url === HOOK_URL)).toHaveLength(postedUrls.filter((url) => url === OTHER_URL).length);
    const records = run.dispatchResult?.records ?? [];
    expect(records.length).toBe(postedUrls.length);
    expect(records.every((record) => record.status === "delivered")).toBe(true);
  });

  it("delivers a model route drift worker cycle with an empty sink id to that sink's URL", async () => {
    const { run, postedUrls } = await runModelRouteCycle([{ id: "", kind: "webhook", target: HOOK_URL }]);

    expect(postedUrls.length).toBeGreaterThan(0);
    expect([...new Set(postedUrls)]).toEqual([HOOK_URL]);
    expect(run.dispatchResult?.status).toBe("sent");
  });

  it("delivers a model route drift worker cycle with a repeated sink id to each sink's own URL", async () => {
    const { run, postedUrls } = await runModelRouteCycle([
      { id: SINK_ID, kind: "webhook", target: HOOK_URL },
      { id: SINK_ID, kind: "webhook", target: OTHER_URL }
    ]);

    expect([...new Set(postedUrls)].sort()).toEqual([HOOK_URL, OTHER_URL].sort());
    expect(postedUrls.filter((url) => url === HOOK_URL)).toHaveLength(postedUrls.filter((url) => url === OTHER_URL).length);
    expect(run.dispatchResult?.status).toBe("sent");
    expect(run.dispatchResult?.records.every((record) => record.status === "sent")).toBe(true);
  });
});
