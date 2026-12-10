// Each adaptive helper, on its own, changes what the model is sent (a bracketed hint in a later
// request) or records its trace events; without any helper, no request carries a hint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as example } from "./adaptive.ts";
import { RECORDED, main as noKey } from "./adaptive-no-key.ts";

test("each helper shows up in the requests or the trace", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await noKey(), [
    "curiosity       hint [CURIOSITY] in request 2",
    "pressure        hint [PRESSURE] in request 3",
    "toolSkill       hint [TOOL-SKILL] in request 4",
    "toolForge       hint [TOOL-FORGE] in request 3",
    "foraging        hint [RESEARCH] in request 3",
    "embodiment      trace: embodiment.recalled, embodiment.remembered",
    "contextManager  trace: context.assembled, context.reviewed, context.fresh_start"
  ]);
});

test("the default runs the example with curiosity on", async () => {
  const { result } = await withReplay({ exchanges: RECORDED }, () => example());
  assert.ok(result.trace.events.some((e) => e.kind === "curiosity.observed"));
});

test("with no helper, no request carries a hint", async () => {
  let calls = 0;
  const fetchStatus = tool({
    name: "fetch_status",
    description: "Fetch the service status.",
    inputSchema: {},
    execute: () => {
      calls += 1;
      if (calls < 3) throw new Error("timeout");
      return { up: true };
    }
  });
  const { requests } = await withReplay({ exchanges: RECORDED }, () =>
    runAgent({ name: "Ops", instructions: "Check the status.", model: "openai:gpt-4o-mini", tools: [fetchStatus] }, "Is the status service up?")
  );
  for (const request of requests) {
    assert.doesNotMatch([request.view.system, ...request.view.messages.map((m) => m.text)].join("\n"), /\[[A-Z-]+\]/);
  }
});
