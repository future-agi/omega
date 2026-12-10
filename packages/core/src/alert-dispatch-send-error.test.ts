import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore,
  InMemoryAgentReleaseDeploymentDriftAlertDispatchStore,
  InMemoryAgentReleaseScorecardAlertDispatchStore,
  InMemoryAppProofBundleDriftAlertDispatchStore,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  dispatchModelRoutePolicyDriftAlertDeliveryPlan,
  type A2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  type AgentReleaseDeploymentDriftAlertDeliveryPlan,
  type AgentReleaseScorecardAlertDeliveryPlan,
  type AppProofBundleDriftAlertDeliveryPlan,
  type ModelRoutePolicyDriftAlertDeliveryPlan
} from "./index.js";

const AT = "2026-11-30T00:00:00.000Z";
const SINK_ID = "ops-hook";

// Built at runtime so no literal hook URL or path token sits in the source.
const PATH_TOKEN = ["T", "0".repeat(4), "B", "9".repeat(6), "x".repeat(12)].join("");
const HOOK_HOST = ["hooks", "example", "test"].join(".");
const HOOK_URL = "https://" + HOOK_HOST + "/services/" + PATH_TOKEN;
const MESSAGE_TEXT = "socket closed by peer while posting to " + HOOK_URL;

interface StoredSendError {
  readonly sinkId: string;
  readonly status: string;
  readonly error?: string | undefined;
}

interface AlertKind {
  readonly name: string;
  dispatch(): Promise<{ readonly record: StoredSendError; readonly stored: StoredSendError | undefined }>;
}

function connectRefused(): TypeError {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9 for " + HOOK_URL), { code: "ECONNREFUSED" });
  return new TypeError("fetch failed: " + HOOK_URL, { cause });
}

function stubFetch(outcome: () => Promise<Response>): void {
  vi.stubGlobal("fetch", vi.fn(async () => outcome()));
}

function firstRecord<T extends { readonly records: readonly StoredSendError[] }>(result: T | undefined): StoredSendError | undefined {
  return result?.records[0];
}

const scorecardPlan: AgentReleaseScorecardAlertDeliveryPlan = {
  id: "scorecard_plan", generatedAt: AT, fingerprint: "scorecard_fp", historyId: "scorecard_history", cadence: "manual",
  sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
  deliveries: [{
    id: "scorecard_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "scorecard_alert",
    alertKind: "multi_agent_regression", severity: "critical", releaseId: "candidate", baselineReleaseId: "baseline",
    agentId: "agent", environment: "production", title: "Scorecard regressed", message: "Scorecard regressed.",
    dedupeKey: "scorecard:ops", cadence: "manual", createdAt: AT
  }],
  suppressions: [], summary: {}
};

const deploymentDriftPlan: AgentReleaseDeploymentDriftAlertDeliveryPlan = {
  id: "drift_plan", generatedAt: AT, fingerprint: "drift_fp", historyId: "drift_history", cadence: "manual",
  sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
  deliveries: [{
    id: "drift_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "drift_alert",
    alertKind: "target_regression", severity: "critical", releaseId: "release", reportId: "drift_report", targetId: "api",
    agentId: "agent", environment: "production", title: "Target regressed", message: "Target regressed.",
    dedupeKey: "drift:ops", cadence: "manual", createdAt: AT
  }],
  suppressions: [], summary: {}
};

const appProofDriftPlan: AppProofBundleDriftAlertDeliveryPlan = {
  id: "proof_plan", generatedAt: AT, fingerprint: "proof_fp", historyId: "proof_history", cadence: "manual",
  sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
  deliveries: [{
    id: "proof_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "proof_alert",
    alertKind: "pass_regression", severity: "critical", bundleId: "bundle", baselineRecordId: "baseline_record",
    candidateRecordId: "candidate_record", title: "Proof regressed", message: "Proof regressed.",
    dedupeKey: "proof:ops", cadence: "manual", createdAt: AT
  }],
  suppressions: [], summary: {}
};

const a2aRotationPlan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan = {
  id: "rotation_plan", generatedAt: AT, fingerprint: "rotation_fp", historyId: "rotation_history", cadence: "manual",
  sinks: [{ id: SINK_ID, kind: "webhook", target: HOOK_URL }],
  deliveries: [{
    id: "rotation_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "rotation_alert",
    alertCode: "rotation_not_ready", severity: "warning", title: "Rotation not ready", message: "Rotation not ready.",
    dedupeKey: "rotation:ops", cadence: "manual", createdAt: AT
  }],
  suppressions: [], summary: {}
};

const modelRoutePlan: ModelRoutePolicyDriftAlertDeliveryPlan = {
  id: "route_plan", generatedAt: AT, fingerprint: "route_fp", scheduleId: "schedule", cadence: "manual",
  sinks: [], alerts: [], suppressions: [], summary: {},
  deliveries: [{
    id: "route_delivery", sinkId: SINK_ID, sinkKind: "webhook", target: HOOK_URL, alertId: "route_alert",
    severity: "critical", status: "rollback_recommended", policyRecordId: "policy_record", policyId: "policy",
    routerId: "router", title: "Model route drift", message: "Roll back.", dedupeKey: "route:ops", cadence: "manual",
    createdAt: AT
  }]
};

const KINDS: readonly AlertKind[] = [
  {
    name: "release scorecard",
    async dispatch() {
      const store = new InMemoryAgentReleaseScorecardAlertDispatchStore();
      const result = await dispatchAgentReleaseScorecardAlertDeliveryPlan(scorecardPlan, { dryRun: false, dispatchedAt: AT, store });
      return { record: result.records[0]!, stored: firstRecord(await store.getDispatch(result.id)) };
    }
  },
  {
    name: "deployment drift",
    async dispatch() {
      const store = new InMemoryAgentReleaseDeploymentDriftAlertDispatchStore();
      const result = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(deploymentDriftPlan, { dryRun: false, dispatchedAt: AT, store });
      return { record: result.records[0]!, stored: firstRecord(await store.getDispatch(result.id)) };
    }
  },
  {
    name: "app proof drift",
    async dispatch() {
      const store = new InMemoryAppProofBundleDriftAlertDispatchStore();
      const result = await dispatchAppProofBundleDriftAlertDeliveryPlan(appProofDriftPlan, { dryRun: false, dispatchedAt: AT, store });
      return { record: result.records[0]!, stored: firstRecord(await store.getDispatch(result.id)) };
    }
  },
  {
    name: "a2a trust rotation",
    async dispatch() {
      const store = new InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore();
      const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(a2aRotationPlan, { dryRun: false, dispatchedAt: AT, store });
      return { record: result.records[0]!, stored: firstRecord(await store.getDispatch(result.id)) };
    }
  },
  {
    name: "model route drift",
    async dispatch() {
      const result = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(modelRoutePlan, { execute: true, now: AT });
      return { record: result.records[0]!, stored: result.records[0] };
    }
  }
];

function expectStoredError(kind: AlertKind, outcome: { readonly record: StoredSendError; readonly stored: StoredSendError | undefined }, expected: string): void {
  for (const record of [outcome.record, outcome.stored]) {
    expect(record, kind.name).toBeDefined();
    expect(record!.status, kind.name).toBe("failed");
    expect(record!.error, kind.name).toBe(expected);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(KINDS)("$name alert dispatch record send failure", (kind) => {
  it("stores a fetch failure whose message carries a hook URL without the URL, its path token or the message", async () => {
    stubFetch(async () => {
      throw new Error(MESSAGE_TEXT);
    });
    const outcome = await kind.dispatch();
    for (const record of [outcome.record, outcome.stored]) {
      const error = record?.error ?? "";
      expect(error, kind.name).not.toContain(HOOK_URL);
      expect(error, kind.name).not.toContain(HOOK_HOST);
      expect(error, kind.name).not.toContain(PATH_TOKEN);
      expect(error, kind.name).not.toContain("socket closed by peer");
    }
    expectStoredError(kind, outcome, "Error");
  });

  it("stores only the status rendering for a 4xx or 5xx response", async () => {
    for (const status of [404, 503]) {
      stubFetch(async () => new Response("upstream said " + HOOK_URL, { status }));
      expectStoredError(kind, await kind.dispatch(), `HTTP ${status}`);
    }
  });

  it("stores the error class and the ECONNREFUSED cause code for a connect refusal", async () => {
    stubFetch(async () => {
      throw connectRefused();
    });
    const outcome = await kind.dispatch();
    expectStoredError(kind, outcome, "TypeError ECONNREFUSED");
    expect(outcome.stored?.error ?? "", kind.name).not.toContain(PATH_TOKEN);
  });

  it("identifies the destination by its configured sink id rather than its URL", async () => {
    stubFetch(async () => {
      throw connectRefused();
    });
    const outcome = await kind.dispatch();
    for (const record of [outcome.record, outcome.stored]) {
      expect(record?.sinkId, kind.name).toBe(SINK_ID);
      expect(record?.error ?? "", kind.name).not.toContain(HOOK_HOST);
    }
  });
});

describe("model route drift alert dispatch loop failure", () => {
  it("stores a thrown sender error as its class and cause code without the message or URL", async () => {
    const outcome = await dispatchModelRoutePolicyDriftAlertDeliveryPlan(modelRoutePlan, {
      execute: true,
      now: AT,
      senders: {
        webhook: () => {
          throw connectRefused();
        }
      }
    });
    const record = outcome.records[0]!;
    expect(record.sinkId).toBe(SINK_ID);
    expect(record.status).toBe("failed");
    expect(record.error).toBe("TypeError ECONNREFUSED");
  });
});
