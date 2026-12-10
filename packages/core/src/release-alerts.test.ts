import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentReleaseDeploymentDriftAlertDispatchStore,
  FileAgentReleaseScorecardAlertDispatchStore,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  formatAgentReleaseDeploymentDriftAlertDispatchResult,
  formatAgentReleaseScorecardAlertDispatchResult,
  summarizeAgentReleaseDeploymentDriftAlertDispatchResult,
  summarizeAgentReleaseScorecardAlertDispatchResult,
  type AgentReleaseDeploymentDriftAlertDeliveryPlan,
  type AgentReleaseDeploymentDriftAlertHttpRequest,
  type AgentReleaseScorecardAlertDeliveryPlan,
  type AgentReleaseScorecardAlertHttpRequest
} from "./index.js";

describe("release alert dispatch", () => {
  it("delivers file and webhook alerts with a persisted audit trail", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-alerts-"));
    const outboxPath = path.join(tmp, "alerts.jsonl");
    const storePath = path.join(tmp, "dispatches.json");
    const requests: AgentReleaseScorecardAlertHttpRequest[] = [];
    try {
      const plan = alertPlan(outboxPath);
      const store = new FileAgentReleaseScorecardAlertDispatchStore(storePath);
      const dispatch = await dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, {
        dryRun: false,
        dispatchedAt: "2026-05-24T00:00:00.000Z",
        store,
        httpPost: async (request) => {
          requests.push(request);
          return { ok: true, status: 202, body: "accepted" };
        }
      });

      expect(dispatch.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ sinkKind: "file", status: "delivered", transport: "file" }),
        expect.objectContaining({ sinkKind: "webhook", status: "delivered", transport: "http" })
      ]));
      expect(dispatch.summary).toMatchObject({ attempts: 2, delivered: 2, failed: 0 });
      expect(summarizeAgentReleaseScorecardAlertDispatchResult(dispatch)).toMatchObject({
        records: 2,
        summary: expect.objectContaining({ delivered: 2 })
      });
      expect(formatAgentReleaseScorecardAlertDispatchResult(dispatch)).toContain("Omega release alert dispatch");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        url: "https://ops.example/releases",
        dedupeKey: "release:candidate:multi_agent_regression:ops"
      });

      const outbox = await readFile(outboxPath, "utf8");
      expect(outbox).toContain("release:candidate:multi_agent_regression:file");
      expect((await store.getDispatch(dispatch.id))?.id).toBe(dispatch.id);
      expect(await store.listDispatches({ status: "delivered" })).toHaveLength(1);
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        dispatches: [expect.objectContaining({ id: dispatch.id, records: expect.any(Array) })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("records dry-run attempts without touching sinks", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-alerts-dry-"));
    const outboxPath = path.join(tmp, "alerts.jsonl");
    try {
      const dispatch = await dispatchAgentReleaseScorecardAlertDeliveryPlan(alertPlan(outboxPath), {
        dispatchedAt: "2026-05-24T00:00:00.000Z",
        httpPost: async () => {
          throw new Error("dry-run must not call HTTP");
        }
      });
      expect(dispatch.dryRun).toBe(true);
      expect(dispatch.records.every((record) => record.status === "dry_run")).toBe(true);
      expect(dispatch.summary).toMatchObject({ attempts: 2, dryRun: 2, delivered: 0 });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("delivers deployment drift alerts with release-report audit fields", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-release-drift-alerts-"));
    const outboxPath = path.join(tmp, "drift-alerts.jsonl");
    const storePath = path.join(tmp, "drift-dispatches.json");
    const requests: AgentReleaseDeploymentDriftAlertHttpRequest[] = [];
    try {
      const plan = deploymentDriftAlertPlan(outboxPath);
      const store = new FileAgentReleaseDeploymentDriftAlertDispatchStore(storePath);
      const dispatch = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(plan, {
        dryRun: false,
        dispatchedAt: "2026-05-24T00:00:00.000Z",
        store,
        httpPost: async (request) => {
          requests.push(request);
          return { ok: true, status: 202, body: "accepted" };
        }
      });

      expect(dispatch.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ sinkKind: "file", status: "delivered", transport: "file", reportId: "deployment_drift_report_1" }),
        expect.objectContaining({ sinkKind: "webhook", status: "delivered", transport: "http", targetId: "api" })
      ]));
      expect(dispatch.summary).toMatchObject({ attempts: 2, delivered: 2, failed: 0, reports: 1 });
      expect(summarizeAgentReleaseDeploymentDriftAlertDispatchResult(dispatch)).toMatchObject({
        records: 2,
        summary: expect.objectContaining({ delivered: 2, reports: 1 })
      });
      expect(formatAgentReleaseDeploymentDriftAlertDispatchResult(dispatch)).toContain("Omega release deployment drift alert dispatch");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        url: "https://ops.example/deployment-drift",
        dedupeKey: "drift:release:api:ops"
      });

      const outbox = await readFile(outboxPath, "utf8");
      expect(outbox).toContain("omega.release_deployment_drift_alert");
      expect(outbox).toContain("deployment_drift_report_1");
      expect((await store.getDispatch(dispatch.id))?.id).toBe(dispatch.id);
      expect(await store.listDispatches({ status: "delivered" })).toHaveLength(1);
      expect(JSON.parse(await readFile(storePath, "utf8"))).toMatchObject({
        version: 1,
        dispatches: [expect.objectContaining({ id: dispatch.id, records: expect.any(Array) })]
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function alertPlan(outboxPath: string): AgentReleaseScorecardAlertDeliveryPlan {
  return {
    id: "scorecard_alert_plan_test",
    generatedAt: "2026-05-24T00:00:00.000Z",
    fingerprint: "plan_fingerprint",
    historyId: "scorecard_history_test",
    cadence: "hourly",
    sinks: [
      { id: "file", kind: "file", target: outboxPath },
      { id: "ops", kind: "webhook", target: "https://ops.example/releases" }
    ],
    deliveries: [
      {
        id: "delivery_file",
        sinkId: "file",
        sinkKind: "file",
        target: outboxPath,
        alertId: "scorecard_alert_team",
        alertKind: "multi_agent_regression",
        severity: "critical",
        releaseId: "candidate",
        baselineReleaseId: "baseline",
        agentId: "agent",
        environment: "production",
        title: "Team eval evidence regressed",
        message: "Workflow eval evidence dropped against baseline.",
        dedupeKey: "release:candidate:multi_agent_regression:file",
        cadence: "hourly",
        createdAt: "2026-05-24T00:00:00.000Z"
      },
      {
        id: "delivery_ops",
        sinkId: "ops",
        sinkKind: "webhook",
        target: "https://ops.example/releases",
        alertId: "scorecard_alert_team",
        alertKind: "multi_agent_regression",
        severity: "critical",
        releaseId: "candidate",
        baselineReleaseId: "baseline",
        agentId: "agent",
        environment: "production",
        title: "Team eval evidence regressed",
        message: "Workflow eval evidence dropped against baseline.",
        dedupeKey: "release:candidate:multi_agent_regression:ops",
        cadence: "hourly",
        createdAt: "2026-05-24T00:00:00.000Z"
      }
    ],
    suppressions: [],
    summary: { deliveries: 2 }
  };
}

function deploymentDriftAlertPlan(outboxPath: string): AgentReleaseDeploymentDriftAlertDeliveryPlan {
  return {
    id: "deployment_drift_alert_plan_test",
    generatedAt: "2026-05-24T00:00:00.000Z",
    fingerprint: "drift_plan_fingerprint",
    historyId: "deployment_drift_history_test",
    cadence: "hourly",
    sinks: [
      { id: "file", kind: "file", target: outboxPath },
      { id: "ops", kind: "webhook", target: "https://ops.example/deployment-drift" }
    ],
    deliveries: [
      {
        id: "drift_delivery_file",
        sinkId: "file",
        sinkKind: "file",
        target: outboxPath,
        alertId: "deployment_drift_alert_api",
        alertKind: "target_regression",
        severity: "critical",
        releaseId: "release",
        reportId: "deployment_drift_report_1",
        targetId: "api",
        agentId: "agent",
        environment: "production",
        title: "Deployment target regressed",
        message: "Deployment target api regressed from ready to failed.",
        dedupeKey: "drift:release:api:file",
        cadence: "hourly",
        createdAt: "2026-05-24T00:00:00.000Z"
      },
      {
        id: "drift_delivery_ops",
        sinkId: "ops",
        sinkKind: "webhook",
        target: "https://ops.example/deployment-drift",
        alertId: "deployment_drift_alert_api",
        alertKind: "target_regression",
        severity: "critical",
        releaseId: "release",
        reportId: "deployment_drift_report_1",
        targetId: "api",
        agentId: "agent",
        environment: "production",
        title: "Deployment target regressed",
        message: "Deployment target api regressed from ready to failed.",
        dedupeKey: "drift:release:api:ops",
        cadence: "hourly",
        createdAt: "2026-05-24T00:00:00.000Z"
      }
    ],
    suppressions: [],
    summary: { deliveries: 2 }
  };
}
