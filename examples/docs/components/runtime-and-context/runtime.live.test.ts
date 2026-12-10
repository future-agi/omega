// The runtime-and-context page, live: a real model's run, cancelled while its tool runs. The tool's
// context carries the run's identity and the cancel signal; aborting stops the tool and rejects the run.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/runtime-and-context/runtime.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";

const live = liveModel();

test("aborting a real run stops the tool through its context signal", { skip: live.skip }, async () => {
  const cancel = new AbortController();
  const events: string[] = [];
  let runId: string | undefined;
  const slowSearch = tool({
    name: "slow_search",
    description: "Search a slow index.",
    inputSchema: { query: "string" },
    execute: async ({ query }: { query: string }, context) => {
      runId = context.runId;
      events.push("search started");
      setTimeout(() => cancel.abort(), 50);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 30_000);
        context.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          events.push("search stopped");
          resolve();
        });
      });
      return { query, hits: [] };
    }
  });
  const started = Date.now();
  try {
    await runAgent(
      { name: "Researcher", instructions: "Call slow_search first, then answer.", model: live.id!, tools: [slowSearch] },
      "Find papers on sandboxing.",
      { providers: [live.provider!], run: { signal: cancel.signal } }
    );
    events.push("run finished");
  } catch (error) {
    events.push(`run rejected: ${(error as Error).name}`);
  }
  liveLog(`model: ${live.label}`);
  for (const event of events) liveLog(event);
  assert.deepEqual(events.slice(0, 2), ["search started", "search stopped"]);
  assert.match(events[2]!, /^run rejected: /);
  assert.equal(typeof runId, "string");
  assert.ok(Date.now() - started < 30_000, "the run stopped well before the tool's 30 s timer");
});
