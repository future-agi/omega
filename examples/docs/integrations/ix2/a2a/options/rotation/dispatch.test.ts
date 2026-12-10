// The dispatch is a dry run unless dryRun is false; then the webhook goes through httpPost with the
// alert headers and the sink's metadata.headers, the file sink appends to its outbox, and the store
// keeps the attempt. A sink with nowhere to send is skipped; senders and consoleWriter take over
// their sink kinds.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createA2AAgentCardTrustProviderRotationAlertDeliveryPlan as createPlan,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan as dispatch,
  type A2AAgentCardTrustProviderRotationHistory as History
} from "@omega/core";
import { main as example } from "./dispatch.ts";
import { main as output } from "./dispatch-output.ts";

test("alert dispatch options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plan, sent, posted, outbox } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "dry run: dry_run, dry_run, dry_run, dry_run",
    "on-call      delivered via http",
    "on-call      delivered via http",
    "on-call      delivered via http",
    "key-audit    delivered via file",
    "webhook: 3 POSTs, severity critical, x-team payments",
    "stored dispatches: 1"
  ]);
  assert.equal(posted[0]!.url, "https://alerts.example/a2a");
  assert.equal(posted[0]!.headers["x-omega-alert-dedupe-key"], plan.deliveries[0]!.dedupeKey);
  assert.equal(outbox.length, 1, "one line appended for the one key-audit delivery");
  assert.equal(sent.dryRun, false);
  assert.ok(sent.records.every((record) => record.attemptedAt === "2026-09-22T09:07:00.000Z"));

  const oneAlert: History = {
    status: "not_ready",
    snapshots: [],
    consecutiveFailureCount: 1,
    alerts: [{
      id: "alert-1",
      code: "rotation_not_ready",
      severity: "critical",
      message: "Not ready.",
      observedAt: "2026-09-22T09:00:00.000Z"
    }]
  };
  const tickets = createPlan(oneAlert, { sinks: [{ id: "tickets", kind: "ticket" }] });
  const skipped = await dispatch(tickets, { dryRun: false });
  assert.equal(skipped.records[0]!.status, "skipped", "no http(s) target, outboxPath or sender");
  const custom = await dispatch(tickets, {
    dryRun: false,
    senders: { ticket: () => ({ ok: true, transport: "custom", target: "TICKET-1" }) }
  });
  assert.equal(custom.records[0]!.status, "delivered");
  assert.equal(custom.records[0]!.target, "unparseable");
  const titles: string[] = [];
  await dispatch(createPlan(oneAlert), {
    dryRun: false,
    consoleWriter: (delivery) => void titles.push(delivery.title)
  });
  assert.deepEqual(titles, ["CRITICAL rotation_not_ready for unknown-peer"]);
  const capped = await dispatch(plan, { maxDeliveries: 1 });
  assert.equal(capped.records.length, 1, "maxDeliveries caps the attempts");
  assert.equal(typeof example, "function");
});
