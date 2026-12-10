// Every exchange is recorded in the trace sink under the request's traceId and runId, with the
// client's and the request's metadata, and the local and remote identities.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./trace-and-identity.ts";
import { main as output } from "./trace-and-identity-output.ts";

test("trace, metadata and identities", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { exchange, events } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "trace sink: agent.task.delegated, agent.message.sent, agent.message.sent, agent.message.sent, agent.task.completed",
    "  trace trip-42, run run-7",
    "from travel-desk to a2a:fx-desk",
    "metadata: team travel, ticket T-9"
  ]);
  assert.equal(events.length, exchange.traceEvents.length);
  assert.ok(!JSON.stringify(exchange.interactionTrace).includes("230.00"), "the artifact text is not in the trace");
  assert.equal(typeof main, "function");
});
