// Dispatch alerts: one scorecard alert plan, three sinks. The webhook takes only blocking
// regressions and is posted to; the team chat sink writes to an outbox file; the email sink has no
// target and no outbox, so its deliveries are skipped with a reason.
import { join } from "node:path";
import {
  createAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  type AgentReleaseScorecardHistory
} from "@omega/core";

export async function main(history: AgentReleaseScorecardHistory, dir: string) {
  const plan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
    generatedAt: "2026-09-27T02:00:00.000Z",
    sinks: [
      {
        id: "pager", kind: "webhook", target: "https://alerts.example.com/release",
        alertKinds: ["blocking_regression"] // (1)
      },
      {
        id: "chat", kind: "team_chat",
        metadata: { outboxPath: join(dir, "chat-outbox.jsonl") } // (2)
      },
      { id: "mail", kind: "email" } // (3)
    ]
  });
  const reasons = [...new Set(plan.suppressions.map((suppression) => suppression.reason))];
  console.log(`plan: ${plan.deliveries.length} deliveries, ` +
    `${plan.suppressions.length} suppressed (${reasons.join(", ")})`);

  const dispatched = await dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, {
    dryRun: false // (4)
  });
  for (const sinkId of ["pager", "chat", "mail"]) {
    const records = dispatched.records.filter((record) => record.sinkId === sinkId);
    const outcomes = new Set(records.map((r) =>
      r.error !== undefined ? `${r.status}: ${r.error}` : `${r.status} via ${r.transport}`));
    console.log(`${sinkId}: ${records.length} ${[...outcomes].join("; ")}`);
  }
  return { plan, dispatched };
}
