// The events-and-hooks page, live: a trace sink and the run hooks on a real model's run. The events
// arrive in the order the page lists, and onToolResult sees the real tool result.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/events-and-hooks/events.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool, type TraceEvent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();
const WATCH = new Set(["run.started", "model.requested", "tool.started", "tool.finished", "run.finished"]);

test("a real run records events in order, and the hooks fire on it", { skip: live.skip }, async () => {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const lines: string[] = [];
  const hooks: string[] = [];
  const result = await runAgent(
    { name: "Order support", instructions: "Call lookup_order, then answer.", model: live.id!, tools: [lookupOrder] },
    "Where is order A-1042?",
    {
      providers: [live.provider!],
      trace: {
        record(event: TraceEvent) {
          if (!WATCH.has(event.kind)) return;
          const name = typeof event.data.name === "string" ? ` ${event.data.name}` : "";
          lines.push(`${event.kind}${name}`);
        }
      },
      run: {
        onToolResult: (toolResult) => { hooks.push(`onToolResult ${toolResult.name} ok=${toolResult.ok}`); }
      }
    }
  );

  liveLog(`model: ${live.label}`);
  for (const line of [...lines, ...hooks]) liveLog(line);
  liveLog(`answer: ${result.content}`);
  assert.equal(lines[0], "run.started");
  assert.equal(lines.at(-1), "run.finished");
  const toolStart = lines.indexOf("tool.started lookup_order");
  assert.ok(toolStart > lines.indexOf("model.requested"), "the model is asked before the tool runs");
  assert.ok(lines.indexOf("tool.finished lookup_order") > toolStart);
  assert.deepEqual(hooks, ["onToolResult lookup_order ok=true"]);
  assert.match(liveText(result.content), /shipped/i);
});
