// Limit turns and tool calls, live: the page's caps (3 turns, 4 tool calls) on a real model, and
// howItStopped() reading the run. A real model usually searches once and answers, well inside the
// caps; the keyless test beside the example drives a model that loops until a cap ends it.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/agents/ha/limit-turns-and-tool-calls.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { howItStopped, searchDocs } from "./limit-turns-and-tool-calls.ts";

const live = liveModel();

test("a real model searches, answers, and stays inside both caps", { skip: live.skip }, async () => {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(live.provider!),
    tools: new ToolRegistry({ validateInput: true }).register(searchDocs),
    trace,
    maxTurns: 3
  });
  const result = await runtime.run(
    { id: "docs-helper", name: "Docs helper", instructions: "Search the docs, then answer in one sentence.", model: live.id!, tools: ["search_docs"] },
    { input: "How do I rotate an API key?" },
    { maxToolCalls: 4 }
  );
  const stop = howItStopped(result, await trace.list(result.traceId));
  liveLog(`model: ${live.label}`);
  liveLog(`tool turns: ${stop.toolTurns}, calls run: ${stop.ran}, skipped: ${stop.skipped}`);
  liveLog(`answer forced: ${stop.forced ? "yes" : "no"}; answer: ${liveText(result.content)}`);
  assert.ok(stop.toolTurns >= 1 && stop.toolTurns <= 3);
  assert.ok(stop.ran <= 4);
  assert.match(liveText(result.content), /Settings|API keys|Rotate/i);
});
