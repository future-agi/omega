// Let a model delegate, live: the page's lead and delegate tool with a real model as the lead and as
// the lanes' worker. The lead decides to delegate, and both lanes finish.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createDelegateSocietyTool, createMockDecompositionProvider, createOmega } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { lanes, type Delegation } from "./let-a-model-delegate.ts";

const live = liveModel();

test("a real lead delegates, and both lanes run on a real worker", { skip: live.skip }, async () => {
  const delegate = createDelegateSocietyTool({
    workerProvider: live.provider!,
    decompositionProvider: createMockDecompositionProvider(lanes),
    defaultDepth: 0,
    maxPeerRounds: 0,
    termination: { maxWallClockMs: 300_000 }
  });
  const lead = agent({ id: "lead", name: "Plans lead", instructions: "Answer plan questions. Delegate work with independent parts to the society.", model: live.id!, tools: [delegate] });
  const app = createOmega({ providers: [live.provider!], agents: [lead], approveTool: async (request) => ({ approved: request.toolName === "delegate_to_society" }) });
  const result = await app.run("lead", "Compare our plan tiers: price and seat limit for each.");
  const call = result.toolResults.find((toolResult) => toolResult.name === delegate.name);
  const delegation = call?.content as Delegation | undefined;
  liveLog(`model: ${live.label}`);
  liveLog(`delegated: ${call !== undefined}`);
  liveLog(`executionSucceeded: ${delegation?.executionSucceeded}`);
  liveLog(`lanes finished: ${delegation?.completedMemberCount}`);
  liveLog(`answer: ${liveText(result.content).slice(0, 400)}`);
  assert.ok(call !== undefined, "the lead delegated");
  assert.equal(delegation?.completedMemberCount, 2);
});
