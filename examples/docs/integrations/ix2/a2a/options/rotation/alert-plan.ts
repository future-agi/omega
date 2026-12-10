// Alert delivery plan: route a rotation history's alerts to sinks, each with its own filters.
// A plan is data; dispatch.ts sends it.
import {
  createA2AAgentCardTrustProviderRotationAlertDeliveryPlan as createPlan,
  type A2AAgentCardTrustProviderRotationAlertDeliveryPlanOptions as PlanOptions,
  type A2AAgentCardTrustProviderRotationHistory as History
} from "@omega/core";

export function planOptions(outbox: string): PlanOptions {
  return {
    generatedAt: "2026-09-22T09:05:00.000Z", // (1)
    cadence: "daily",
    releaseId: "fx-2026.09", // (2)
    agentId: "travel-desk",
    environment: "production",
    sinks: [
      {
        id: "on-call",
        kind: "webhook",
        target: "https://alerts.example/a2a",
        minSeverity: "critical", // (3)
        metadata: { headers: { "x-team": "payments" } }
      },
      {
        id: "key-audit",
        kind: "file",
        target: outbox,
        minSeverity: "info",
        alertCodes: ["verification_key_changed"] // (4)
      },
      { id: "hotel-desk", kind: "team_chat", peerIds: ["hotel-desk"] }, // (5)
      { id: "next-release", kind: "email", releaseIds: ["fx-2026.10"] } // (6)
    ]
  };
}

export function main(history: History, outbox: string) {
  const plan = createPlan(history, planOptions(outbox));
  for (const delivery of plan.deliveries) {
    console.log(`deliver ${delivery.sinkId.padEnd(12)} ${delivery.severity} ${delivery.alertCode}`);
  }
  const skipped = new Map<string, string[]>();
  for (const { sinkId, reason } of plan.suppressions) {
    skipped.set(sinkId, [...(skipped.get(sinkId) ?? []), reason]);
  }
  for (const [sinkId, reasons] of skipped) {
    const counted = [...new Set(reasons)].map((reason) =>
      `${reason} x${reasons.filter((item) => item === reason).length}`);
    console.log(`skip    ${sinkId.padEnd(12)} ${counted.join(", ")}`);
  }

  const capped = createPlan(history, { ...planOptions(outbox), maxDeliveries: 2 }); // (7)
  console.log(`maxDeliveries 2: ${capped.deliveries.length} deliveries, ` +
    `${capped.suppressions.length} suppressed`);
  for (const minSeverity of ["warning", "info"] as const) {
    const fallback = createPlan(history, { minSeverity }); // (8)
    const [sink] = fallback.sinks;
    console.log(`no sinks, ${minSeverity}: ${fallback.deliveries.length} to ${sink?.id}`);
  }
  return plan;
}
