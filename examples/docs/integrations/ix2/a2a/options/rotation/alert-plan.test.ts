// Each sink filter suppresses with its own reason; maxDeliveries drops deliveries without recording
// them as suppressed; with no sinks the plan uses one console sink at the plan's minSeverity; the
// plan's labels and cadence travel on every delivery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as example } from "./alert-plan.ts";
import { main as output } from "./alert-plan-output.ts";

test("alert plan sinks and filters", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const plan = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "deliver on-call      critical rotation_not_ready",
    "deliver on-call      critical rotation_regressed",
    "deliver on-call      critical active_key_count_dropped",
    "deliver key-audit    info verification_key_changed",
    "skip    key-audit    code_filtered x3",
    "skip    hotel-desk   peer_filtered x3, below_min_severity x1",
    "skip    next-release release_filtered x3, below_min_severity x1",
    "skip    on-call      below_min_severity x1",
    "maxDeliveries 2: 2 deliveries, 12 suppressed",
    "no sinks, warning: 3 to console",
    "no sinks, info: 4 to console"
  ]);
  assert.ok(plan.deliveries.every((delivery) => delivery.releaseId === "fx-2026.09"));
  assert.ok(plan.deliveries.every((delivery) => delivery.agentId === "travel-desk"));
  assert.ok(plan.deliveries.every((delivery) => delivery.environment === "production"));
  const cadences = new Set(plan.deliveries.map((delivery) => delivery.cadence));
  assert.deepEqual([...cadences], ["daily"], "each sink's cadence falls back to the plan's");
  assert.equal(plan.cadence, "daily");
  assert.equal(plan.generatedAt, "2026-09-22T09:05:00.000Z");
  assert.ok(plan.deliveries.every((delivery) => delivery.createdAt === plan.generatedAt));
  const labels = /Release: fx-2026.09\nAgent: travel-desk\nEnvironment: production/;
  assert.match(plan.deliveries[0]!.message, labels);
  assert.equal(plan.sinks.find((sink) => sink.id === "hotel-desk")?.minSeverity, "warning");
  assert.equal(typeof example, "function");
});
