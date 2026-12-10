// The three lookups share a superstep, and the join receives { inputs: [...] } in edge order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fan-out.ts";

test("a fan-out runs in one superstep and the join sees every output in edge order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();

  assert.equal(run.status, "succeeded");
  assert.equal(log.mock.calls[0]!.arguments[0], "[input] [docs, tickets, changelog] [brief] [final]");
  const brief = run.steps.find((step) => step.nodeId === "brief")!;
  const inputs = (brief.input as { inputs: { name: string }[] }).inputs;
  assert.deepEqual(inputs.map((item) => item.name), ["search_docs", "search_tickets", "search_changelog"]);
  assert.equal(run.output, [
    "docs: The export limit is 10,000 rows.",
    "tickets: 12 tickets asked for larger exports.",
    "changelog: Streaming export shipped in 2.4."
  ].join("\n"));
});
