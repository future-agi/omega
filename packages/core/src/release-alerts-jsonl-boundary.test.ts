import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan
} from "./release-alerts.js";
import type { A2AAgentCardTrustProviderRotationAlertDeliveryPlan } from "./a2a-client.js";
import type { AgentReleaseScorecardAlertDeliveryPlan } from "./releases.js";
import type { AgentReleaseDeploymentDriftAlertDeliveryPlan } from "./deployments.js";
import type { AppProofBundleDriftAlertDeliveryPlan } from "./eval-registry.js";

const AT = "2026-01-01T00:00:00.000Z";
const dispatchOptions = {
  dryRun: false, dispatchedAt: AT,
  httpPost: async (): Promise<never> => { throw new Error("Boundary fixtures must not use HTTP."); }
};
interface Case {
  id: string;
  make(file: string, outbox: boolean): { expected: string; run(): Promise<boolean> };
}

function parts(file: string, outbox: boolean) {
  const kind: "file" | "ticket" = outbox ? "ticket" : "file";
  const cadence: "manual" = "manual";
  const severity: "critical" = "critical";
  const sink = { id: "fixture-sink", kind, ...(outbox ? { metadata: { outboxPath: file } } : { target: file }) };
  const delivery = {
    id: "fixture-delivery", sinkId: sink.id, sinkKind: kind, ...(outbox ? {} : { target: file }),
    alertId: "fixture-alert", severity, title: "Boundary fixture", message: "Synthetic alert",
    dedupeKey: "fixture-dedupe", cadence, createdAt: AT
  };
  const plan = {
    id: "fixture-plan", generatedAt: AT, fingerprint: "fixture-fingerprint", historyId: "fixture-history",
    cadence, sinks: [sink], suppressions: [], summary: {}
  };
  // Independent baseline wire layout: these fields intentionally follow the BASE outbox order.
  const head = {
    planId: plan.id, planFingerprint: plan.fingerprint, sinkId: sink.id, sinkKind: kind,
    ...(outbox ? {} : { target: file }), deliveryId: delivery.id, alertId: delivery.alertId
  };
  const tail = {
    title: delivery.title, message: delivery.message, dedupeKey: delivery.dedupeKey,
    cadence: delivery.cadence, createdAt: delivery.createdAt
  };
  return { plan, delivery, head, tail };
}

const cases: readonly Case[] = [
  {
    id: "R01 trust rotation",
    make(file, outbox) {
      const { plan: base, delivery: item, tail } = parts(file, outbox);
      const delivery: A2AAgentCardTrustProviderRotationAlertDeliveryPlan["deliveries"][number] = {
        ...item, alertCode: "rotation_regressed", peerId: "fixture-peer", releaseId: "fixture-release"
      };
      const plan: A2AAgentCardTrustProviderRotationAlertDeliveryPlan = { ...base, deliveries: [delivery] };
      const expected = JSON.stringify({
        kind: "omega.a2a_trust_rotation_alert", planId: plan.id, planFingerprint: plan.fingerprint,
        historyId: plan.historyId, sinkId: delivery.sinkId, sinkKind: delivery.sinkKind,
        ...(outbox ? {} : { target: file }), deliveryId: delivery.id, alertId: delivery.alertId,
        alertCode: delivery.alertCode, severity: delivery.severity, peerId: delivery.peerId,
        releaseId: delivery.releaseId, ...tail
      }) + "\n";
      return { expected, async run() {
        const result = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(plan, dispatchOptions);
        return result.records.length === 1 && result.records[0]?.status === "delivered";
      } };
    }
  },
  {
    id: "R02 release scorecard",
    make(file, outbox) {
      const { plan: base, delivery: item, head, tail } = parts(file, outbox);
      const delivery: AgentReleaseScorecardAlertDeliveryPlan["deliveries"][number] = {
        ...item, alertKind: "multi_agent_regression", releaseId: "fixture-release", baselineReleaseId: "fixture-baseline"
      };
      const plan: AgentReleaseScorecardAlertDeliveryPlan = { ...base, deliveries: [delivery] };
      const expected = JSON.stringify({
        kind: "omega.release_scorecard_alert", ...head, alertKind: delivery.alertKind, severity: delivery.severity,
        releaseId: delivery.releaseId, baselineReleaseId: delivery.baselineReleaseId, ...tail
      }) + "\n";
      return { expected, async run() {
        const result = await dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, dispatchOptions);
        return result.records.length === 1 && result.records[0]?.status === "delivered";
      } };
    }
  },
  {
    id: "R03 deployment drift",
    make(file, outbox) {
      const { plan: base, delivery: item, head, tail } = parts(file, outbox);
      const delivery: AgentReleaseDeploymentDriftAlertDeliveryPlan["deliveries"][number] = {
        ...item, alertKind: "target_regression", releaseId: "fixture-release", reportId: "fixture-report", targetId: "fixture-target"
      };
      const plan: AgentReleaseDeploymentDriftAlertDeliveryPlan = { ...base, deliveries: [delivery] };
      const expected = JSON.stringify({
        kind: "omega.release_deployment_drift_alert", ...head, alertKind: delivery.alertKind, severity: delivery.severity,
        releaseId: delivery.releaseId, reportId: delivery.reportId, targetId: delivery.targetId, ...tail
      }) + "\n";
      return { expected, async run() {
        const result = await dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(plan, dispatchOptions);
        return result.records.length === 1 && result.records[0]?.status === "delivered";
      } };
    }
  },
  {
    id: "R04 app proof drift",
    make(file, outbox) {
      const { plan: base, delivery: item, head, tail } = parts(file, outbox);
      const delivery: AppProofBundleDriftAlertDeliveryPlan["deliveries"][number] = {
        ...item, alertKind: "coverage_regression", bundleId: "fixture-bundle",
        baselineRecordId: "fixture-baseline", candidateRecordId: "fixture-candidate"
      };
      const plan: AppProofBundleDriftAlertDeliveryPlan = { ...base, deliveries: [delivery] };
      const expected = JSON.stringify({
        kind: "omega.app_proof_drift_alert", ...head, alertKind: delivery.alertKind, severity: delivery.severity,
        bundleId: delivery.bundleId, baselineRecordId: delivery.baselineRecordId,
        candidateRecordId: delivery.candidateRecordId, ...tail
      }) + "\n";
      return { expected, async run() {
        const result = await dispatchAppProofBundleDriftAlertDeliveryPlan(plan, dispatchOptions);
        return result.records.length === 1 && result.records[0]?.status === "delivered";
      } };
    }
  }
];

function standalone(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && "deliveryId" in value && value.deliveryId === "fixture-delivery";
  } catch { return false; }
}

for (const scenario of cases) describe(scenario.id, () => {
  for (const outbox of [false, true]) {
    for (const shape of ["torn", "complete-unterminated", "clean", "empty"]) {
      it(`${outbox ? "outbox" : "file"} ${shape} append preserves the baseline wire layout`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-release-alert-"));
        const file = join(dir, "alerts.jsonl");
        const prefix = shape === "torn" ? '{"interrupted":' : shape === "complete-unterminated" ? '{"prior":true}' : shape === "clean" ? '{"prior":true}\n' : "";
        try {
          await writeFile(file, prefix);
          const operation = scenario.make(file, outbox);
          expect(await operation.run(), "the public dispatcher acknowledges the file delivery").toBe(true);
          const bytes = await readFile(file, "utf8");
          const separator = prefix !== "" && !prefix.endsWith("\n") ? "\n" : "";
          expect(bytes === prefix + separator + operation.expected, "clean output is byte-identical to the pre-migration outbox format").toBe(true);
          expect(standalone(bytes.split("\n").slice(-2)[0] ?? ""), "the acknowledged delivery parses on its own line in a fresh read").toBe(true);
        } finally { await rm(dir, { recursive: true, force: true }); }
      });
    }
    it(`${outbox ? "outbox" : "file"} preserves append failure propagation and continuation`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-release-alert-failure-"));
      const file = join(dir, "alerts.jsonl");
      try {
        await mkdir(file);
        const operation = scenario.make(file, outbox);
        expect(await operation.run().then(() => false, () => true), "a failed append cannot produce an acknowledged delivery").toBe(true);
        await rm(file, { recursive: true });
        await writeFile(file, '{"interrupted":');
        expect(await operation.run(), "a later append may complete after filesystem recovery").toBe(true);
        const bytes = await readFile(file, "utf8");
        expect(standalone(bytes.split("\n").slice(-2)[0] ?? ""), "the recovered delivery survives the independently read boundary").toBe(true);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }
});
