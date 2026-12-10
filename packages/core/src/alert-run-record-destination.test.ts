import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileAgentReleaseDeploymentDriftAlertDispatchStore,
  FileAppProofBundleDriftWorkerRunStore,
  FileModelRoutePolicyDriftWorkerRunStore,
  InMemoryEvalRegistry,
  InMemoryModelRoutePolicyStore,
  checkAgentDeploymentTarget,
  createAgentReleaseRecord,
  createModelRouteOptimizationRecommendation,
  deploymentTargetWithHealthCheck,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  dispatchModelRoutePolicyDriftAlertDeliveryPlan,
  formatAgentReleaseDeploymentDriftSweep,
  formatAppProofBundleDriftWorkerRun,
  formatModelRoutePolicyDriftWorkerRun,
  planModelRoutePolicyApplication,
  readAgentReleaseScorecardAlertOutbox,
  replayAgentReleaseScorecardAlertOutboxEntry,
  runAgentReleaseDeploymentDriftSweep,
  runAppProofBundleDriftWorkerCycle,
  runModelRoutePolicyDriftWorkerCycle,
  summarizeAgentReleaseDeploymentDriftSweep,
  summarizeAppProofBundleDriftWorkerRun,
  summarizeModelRoutePolicyDriftWorkerRun,
  traceEvent,
  type AgentDeploymentTarget,
  type AgentReleaseScorecardAlertDeliveryPlan,
  type AgentSpec,
  type JsonObject,
  type OmegaAppProofReleaseEvidence
} from "./index.js";

const AT = "2026-11-30T00:00:00.000Z";
const SINK_ID = "ops-hook";

// Built at runtime so no literal hook URL, path token or query token sits in the source.
const PATH_TOKEN = ["T", "0".repeat(4), "B", "7".repeat(6), "r".repeat(12)].join("");
const QUERY_TOKEN = ["qv", "6".repeat(8), "y".repeat(10)].join("");
const ROTATED_PATH_TOKEN = ["T", "1".repeat(4), "C", "8".repeat(6), "s".repeat(12)].join("");
const ROTATED_QUERY_TOKEN = ["qr", "9".repeat(8), "x".repeat(10)].join("");
const HOOK_HOST = ["hooks", "example", "test"].join(".");
const HOOK_ORIGIN = "https://" + HOOK_HOST;
const HOOK_URL = HOOK_ORIGIN + "/services/" + PATH_TOKEN + "?token=" + QUERY_TOKEN;
// The URL configured for the sink at send time, rotated after the record was written.
const ROTATED_URL = HOOK_ORIGIN + "/services/" + ROTATED_PATH_TOKEN + "?token=" + ROTATED_QUERY_TOKEN;
// A capital-letter scheme skips the http(s) send, so the alert is queued to the sink's outbox path.
const QUEUED_URL = "HTTPS://" + HOOK_HOST + "/services/" + PATH_TOKEN + "?token=" + QUERY_TOKEN;

interface SendOutcome {
  readonly status: string | undefined;
  readonly error: string | undefined;
  readonly text: string;
}

interface WrittenRecord {
  /** The bytes of the file the run record or outbox entry was written to. */
  readonly bytes: string;
  readonly filePath: string;
}

interface Writer {
  readonly name: string;
  /** Runs the writer with the hook URL configured on its sink and returns the written file. */
  write(dir: string): Promise<WrittenRecord>;
  /** Sends again from the written file, resolving the sink by id from `sinks`. */
  sendFromRecord(written: WrittenRecord, sinks: readonly JsonObject[]): Promise<SendOutcome>;
  /** Writes a record in the shape an older version wrote, with the full hook URL, and returns what its readers export. */
  readOldShape(dir: string, written: WrittenRecord): Promise<{ readonly exported: string; readonly rewritten?: string | undefined }>;
}

function hookSink(target: string, metadata?: JsonObject): JsonObject {
  return { id: SINK_ID, kind: "webhook", target, ...(metadata !== undefined ? { metadata } : {}) };
}

function withOldPlanTargets(plan: JsonObject): JsonObject {
  const restore = (item: JsonObject): JsonObject => {
    const { destination: _destination, ...rest } = item;
    return { ...rest, target: HOOK_URL };
  };
  return {
    ...plan,
    sinks: (plan["sinks"] as JsonObject[]).map(restore),
    deliveries: (plan["deliveries"] as JsonObject[]).map(restore)
  };
}

function firstRun(bytes: string): JsonObject {
  return (JSON.parse(bytes) as { runs: JsonObject[] }).runs[0]!;
}

function dispatchOutcome(result: { readonly records: readonly unknown[] }): SendOutcome {
  const record = result.records[0] as { readonly status?: string; readonly error?: string } | undefined;
  return { status: record?.status, error: record?.error, text: JSON.stringify(result) };
}

const WRITERS: readonly Writer[] = [
  {
    name: "model route drift worker run",
    async write(dir) {
      const filePath = path.join(dir, "model-route-drift-runs.json");
      await runModelRouteDriftCycle(new FileModelRoutePolicyDriftWorkerRunStore(filePath));
      return { bytes: await readFile(filePath, "utf8"), filePath };
    },
    async sendFromRecord(written, sinks) {
      const stored = await new FileModelRoutePolicyDriftWorkerRunStore(written.filePath).listRuns();
      const result = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(stored[0]!.deliveryPlan!, {
        execute: true,
        now: AT,
        sinks
      } as Parameters<typeof dispatchModelRoutePolicyDriftAlertDeliveryPlan>[1]);
      return dispatchOutcome(result);
    },
    async readOldShape(dir, written) {
      const run = firstRun(written.bytes);
      const filePath = path.join(dir, "old-model-route-drift-runs.json");
      await writeFile(filePath, JSON.stringify({ version: 1, runs: [{ ...run, deliveryPlan: withOldPlanTargets(run["deliveryPlan"] as JsonObject) }] }));
      const store = new FileModelRoutePolicyDriftWorkerRunStore(filePath);
      const listed = await store.listRuns();
      const fetched = await store.getRun(listed[0]!.id);
      await store.recordRun({ ...listed[0]!, id: `${listed[0]!.id}_next`, startedAt: "2026-11-30T00:05:00.000Z" });
      return {
        exported: [
          JSON.stringify(listed),
          JSON.stringify(fetched),
          ...listed.map((item) => JSON.stringify(summarizeModelRoutePolicyDriftWorkerRun(item))),
          ...listed.map((item) => formatModelRoutePolicyDriftWorkerRun(item))
        ].join("\n"),
        rewritten: await readFile(filePath, "utf8")
      };
    }
  },
  {
    name: "app proof drift worker run",
    async write(dir) {
      const filePath = path.join(dir, "app-proof-drift-runs.json");
      await runAppProofDriftCycle(new FileAppProofBundleDriftWorkerRunStore(filePath));
      return { bytes: await readFile(filePath, "utf8"), filePath };
    },
    async sendFromRecord(written, sinks) {
      const stored = await new FileAppProofBundleDriftWorkerRunStore(written.filePath).listRuns();
      const result = await dispatchAppProofBundleDriftAlertDeliveryPlan(stored[0]!.deliveryPlan!, {
        dryRun: false,
        dispatchedAt: AT,
        sinks
      } as Parameters<typeof dispatchAppProofBundleDriftAlertDeliveryPlan>[1]);
      return dispatchOutcome(result);
    },
    async readOldShape(dir, written) {
      const run = firstRun(written.bytes);
      const filePath = path.join(dir, "old-app-proof-drift-runs.json");
      await writeFile(filePath, JSON.stringify({ version: 1, runs: [{ ...run, deliveryPlan: withOldPlanTargets(run["deliveryPlan"] as JsonObject) }] }));
      const store = new FileAppProofBundleDriftWorkerRunStore(filePath);
      const listed = await store.listRuns();
      const fetched = await store.getRun(listed[0]!.id);
      await store.recordRun({ ...listed[0]!, id: `${listed[0]!.id}_next`, startedAt: "2026-11-30T00:05:00.000Z" });
      return {
        exported: [
          JSON.stringify(listed),
          JSON.stringify(fetched),
          ...listed.map((item) => JSON.stringify(summarizeAppProofBundleDriftWorkerRun(item))),
          ...listed.map((item) => formatAppProofBundleDriftWorkerRun(item))
        ].join("\n"),
        rewritten: await readFile(filePath, "utf8")
      };
    }
  },
  {
    name: "deployment drift sweep",
    async write(dir) {
      const filePath = path.join(dir, "deployment-drift-sweep.json");
      const sweep = await runDeploymentDriftSweep();
      await writeFile(filePath, `${JSON.stringify(sweep, null, 2)}\n`);
      return { bytes: await readFile(filePath, "utf8"), filePath };
    },
    async sendFromRecord(written, sinks) {
      const sweep = JSON.parse(await readFile(written.filePath, "utf8")) as { deliveryPlan: Parameters<typeof dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan>[0] };
      const storePath = path.join(path.dirname(written.filePath), "deployment-drift-dispatches.json");
      const result = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(sweep.deliveryPlan, {
        dryRun: false,
        dispatchedAt: AT,
        store: new FileAgentReleaseDeploymentDriftAlertDispatchStore(storePath),
        sinks
      } as Parameters<typeof dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan>[1]);
      const outcome = dispatchOutcome(result);
      return { ...outcome, text: `${outcome.text}\n${await readFile(storePath, "utf8")}` };
    },
    async readOldShape(dir, written) {
      const sweep = JSON.parse(written.bytes) as JsonObject;
      const filePath = path.join(dir, "old-deployment-drift-sweep.json");
      await writeFile(filePath, JSON.stringify({ ...sweep, deliveryPlan: withOldPlanTargets(sweep["deliveryPlan"] as JsonObject) }));
      const old = JSON.parse(await readFile(filePath, "utf8")) as Parameters<typeof summarizeAgentReleaseDeploymentDriftSweep>[0];
      const replayed = await this.sendFromRecord({ bytes: "", filePath }, [hookSink(ROTATED_URL)]);
      return {
        exported: [
          JSON.stringify(summarizeAgentReleaseDeploymentDriftSweep(old)),
          formatAgentReleaseDeploymentDriftSweep(old),
          replayed.text
        ].join("\n")
      };
    }
  },
  {
    name: "release scorecard alert outbox entry",
    async write(dir) {
      const filePath = path.join(dir, "outbox", "scorecard-alerts.jsonl");
      const result = await dispatchAgentReleaseScorecardAlertDeliveryPlan(queuedScorecardPlan(filePath), { dryRun: false, dispatchedAt: AT });
      expect(result.records[0]).toMatchObject({ status: "delivered", transport: "outbox" });
      return { bytes: await readFile(filePath, "utf8"), filePath };
    },
    async sendFromRecord(written, sinks) {
      const [entry] = await readAgentReleaseScorecardAlertOutbox(written.filePath);
      const result = await replayAgentReleaseScorecardAlertOutboxEntry(entry!, {
        dispatchedAt: AT,
        sinks
      } as Parameters<typeof replayAgentReleaseScorecardAlertOutboxEntry>[1]);
      return dispatchOutcome(result);
    },
    async readOldShape(dir, written) {
      const entry = JSON.parse(written.bytes.split("\n")[0]!) as JsonObject;
      const { destination: _destination, ...rest } = entry;
      const filePath = path.join(dir, "old-outbox", "scorecard-alerts.jsonl");
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, `${JSON.stringify({ ...rest, target: HOOK_URL })}\n`);
      const entries = await readAgentReleaseScorecardAlertOutbox(filePath);
      const replayed = await this.sendFromRecord({ bytes: "", filePath }, [hookSink(ROTATED_URL)]);
      return { exported: [JSON.stringify(entries), replayed.text].join("\n") };
    }
  }
];

function queuedScorecardPlan(outboxPath: string): AgentReleaseScorecardAlertDeliveryPlan {
  return {
    id: "scorecard_plan", generatedAt: AT, fingerprint: "scorecard_fp", historyId: "scorecard_history", cadence: "manual",
    sinks: [{ id: SINK_ID, kind: "webhook", target: QUEUED_URL, metadata: { outboxPath } }],
    deliveries: [{
      id: "scorecard_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: QUEUED_URL, alertId: "scorecard_alert",
      alertKind: "multi_agent_regression", severity: "critical", releaseId: "candidate", baselineReleaseId: "baseline",
      agentId: "agent", environment: "production", title: "Scorecard regressed", message: "Scorecard regressed.",
      dedupeKey: "scorecard:ops", cadence: "manual", createdAt: AT
    }],
    suppressions: [], summary: {}
  };
}

async function runModelRouteDriftCycle(runStore: FileModelRoutePolicyDriftWorkerRunStore) {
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
      id: "route-drift-run-record",
      intervalMs: 60_000,
      policyRecordId: current.id,
      minObservedCalls: 3,
      maxFallbackRate: 0.2,
      minExpectedProviderSelectionRate: 0.75,
      requirePolicyIdMatch: true,
      dispatchAlerts: true,
      executeDispatch: true,
      sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }]
    },
    policies: [baseline, current],
    events: driftedRouteTraceEvents("unstable-text", "learned-routing-v2"),
    runStore,
    force: true,
    now: AT
  });
}

function routeTraceEvents(preferredProvider: string) {
  const traceId = `trace_run_record_${preferredProvider}`;
  const runId = `run_run_record_${preferredProvider}`;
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
  const traceId = `trace_run_record_drifted_${providerId}`;
  const runId = `run_run_record_drifted_${providerId}`;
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

async function runAppProofDriftCycle(runStore: FileAppProofBundleDriftWorkerRunStore) {
  const registry = new InMemoryEvalRegistry();
  for (const [id, passed, stoppedEarly, score] of [["baseline", true, false, 1], ["regressed", false, true, 0.25]] as const) {
    await registry.saveAppProofBundle({
      bundleId: "run-record-proof-bundle",
      agentId: "run-record-agent",
      workflowId: "run-record-flow",
      releaseId: "release-run-record",
      tags: ["release", "proof"],
      evidence: proofEvidence(id, passed, stoppedEarly, score)
    });
  }
  return runAppProofBundleDriftWorkerCycle({
    schedule: {
      id: "proof-drift-run-record",
      intervalMs: 60_000,
      agentId: "run-record-agent",
      historyLimit: 10,
      minSeverity: "warning",
      sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
      dispatchAlerts: true,
      executeDispatch: true
    },
    records: await registry.listAppProofBundles({ bundleId: "run-record-proof-bundle" }),
    now: AT,
    runStore
  });
}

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

const deploymentTarget: AgentDeploymentTarget = {
  id: "local-server",
  kind: "local_server",
  status: "planned",
  endpoint: "http://127.0.0.1:8787/health",
  adapter: "omega-server"
};

const deploymentAgent: AgentSpec = {
  id: "run_record_deployment_agent",
  name: "Run Record Deployment Agent",
  instructions: "Return portable deployment evidence.",
  model: "echo",
  sandbox: { mode: "none" }
};

async function runDeploymentDriftSweep() {
  const pinnedHealth = await checkAgentDeploymentTarget(deploymentTarget, {
    checkedAt: "2026-11-29T23:00:00.000Z",
    fetch: async () => new Response("ready", { status: 200 })
  });
  const release = createAgentReleaseRecord({
    agent: deploymentAgent,
    policy: {
      id: "run-record-deployment-release",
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
  return runAgentReleaseDeploymentDriftSweep([release], {
    generatedAt: AT,
    statuses: [release.status],
    sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
    fetch: async () => new Response("down", { status: 503 })
  });
}

let dir = "";
let postedUrls: string[] = [];

function expectNoHookToken(label: string, text: string): void {
  for (const value of [PATH_TOKEN, QUERY_TOKEN, ROTATED_PATH_TOKEN, ROTATED_QUERY_TOKEN, "/services/", "token="]) {
    expect(text, label).not.toContain(value);
  }
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-run-record-destination-"));
  postedUrls = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    postedUrls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return new Response("{}", { status: 200 });
  }));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe.each(WRITERS)("$name alert destination", (writer) => {
  it("keeps the hook path token and query value out of the written file", async () => {
    const written = await writer.write(dir);
    expect(written.bytes.length, writer.name).toBeGreaterThan(0);
    expectNoHookToken(`${writer.name} file`, written.bytes);
  });

  it("keeps the sink id and the hook scheme and host in the written file", async () => {
    const written = await writer.write(dir);
    expect(written.bytes, writer.name).toContain(SINK_ID);
    expect(written.bytes, writer.name).toContain(HOOK_HOST);
  });

  it("sends from the written record to the full URL configured for the sink at send time", async () => {
    const written = await writer.write(dir);
    postedUrls = [];
    const outcome = await writer.sendFromRecord(written, [hookSink(ROTATED_URL)]);
    expect(postedUrls.length, writer.name).toBeGreaterThan(0);
    expect([...new Set(postedUrls)], writer.name).toEqual([ROTATED_URL]);
    expect(outcome.status, writer.name).toMatch(/^(?:sent|delivered)$/);
    expectNoHookToken(`${writer.name} send result`, outcome.text);
  });

  it("fails a send from the written record with sink not found when the sink is removed", async () => {
    const written = await writer.write(dir);
    postedUrls = [];
    const outcome = await writer.sendFromRecord(written, []);
    expect(postedUrls, writer.name).toEqual([]);
    expect(outcome.status, writer.name).not.toMatch(/^(?:sent|delivered)$/);
    expect(outcome.error, writer.name).toContain("sink not found");
    expect(outcome.error, writer.name).toContain(SINK_ID);
    expectNoHookToken(`${writer.name} send result`, outcome.text);
  });

  it("reads an older record that holds the full hook URL and exports the hook scheme and host only", async () => {
    const written = await writer.write(dir);
    postedUrls = [];
    const old = await writer.readOldShape(dir, written);
    expect(old.exported, writer.name).toContain(HOOK_HOST);
    expectNoHookToken(`${writer.name} export`, old.exported);
    if (old.rewritten !== undefined) {
      expect(old.rewritten, writer.name).toContain(HOOK_HOST);
      expectNoHookToken(`${writer.name} rewritten file`, old.rewritten);
    }
    for (const url of postedUrls) expect(url, writer.name).toBe(ROTATED_URL);
  });
});
