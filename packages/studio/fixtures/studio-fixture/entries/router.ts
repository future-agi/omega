// Omega Studio fixture entry `router` (one file per entry in the Studio fixture project).
//
//   input -> route (agent: its model answers after 1.5 s with {"route":"fast"} as output.content)
//         -> fast | slow (decision nodes; branch edges test route's output.content) -> final
//
// The model is a function model from @omega/core/testing: deterministic, keyless, never leaves the machine.
// Every run answers the same way, so the fast branch is taken and the slow one is skipped. Its answer streams in
// ROUTE_PIECES (the `messages` stream mode shows them), and before answering it sends one `custom` frame. One question
// is the exception: a question that says FAIL_QUESTION makes the route fail with ROUTE_FAILURE after twice the delay, so
// a turn typed into the composer can fail, with time to type again before it does (studio-ui e2e u2-send-focus: where
// focus lands when it fails).
import {
  agent, agentStep, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge,
  type ModelProvider, type ModelRequest, type ModelStreamEvent
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { emitStudioCustom } from "@omega/studio-protocol";

export const ROUTE_DELAY_MS = 1_500;
export const FAST_ROUTE = JSON.stringify({ route: "fast" });
export const SLOW_ROUTE = JSON.stringify({ route: "slow" });
/** The streamed pieces of FAST_ROUTE, in order (they join to it exactly). */
export const ROUTE_PIECES = ['{"route":', '"fast"}'];
/** A question that says this makes the route fail (after twice ROUTE_DELAY_MS) with ROUTE_FAILURE. */
export const FAIL_QUESTION = "Fail the route, please.";
export const ROUTE_FAILURE = "The route model is down (scripted failure).";
const PIECE_GAP_MS = 100;
const MODEL_ID = "router-function-deterministic";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Everything the user said in a request, as text. */
const asked = (request: ModelRequest) => request.messages.filter((message) => message.role === "user")
  .map((message) => typeof message.content === "string" ? message.content : message.content.map((part) => ("text" in part ? part.text : "")).join(""))
  .join("\n");

/** Deterministic: every call answers FAST_ROUTE after ROUTE_DELAY_MS, so live progress is observable (FAIL_QUESTION fails). */
const answer = functionModel({
  id: MODEL_ID,
  respond: async (request) => {
    emitStudioCustom("route.thinking", { lanes: ["fast", "slow"] });
    await sleep(ROUTE_DELAY_MS);
    if (asked(request).includes(FAIL_QUESTION)) { await sleep(ROUTE_DELAY_MS); throw new Error(ROUTE_FAILURE); }
    return FAST_ROUTE;
  }
});

/** The same function model, streamed: the answer arrives as ROUTE_PIECES, then completes. It bills no provider. */
const model: ModelProvider = {
  id: MODEL_ID,
  billing: "free",
  supports: ["text"],
  generate: (request) => answer.generate(request),
  async *stream(request): AsyncIterable<ModelStreamEvent> {
    const response = await answer.generate(request);
    for (const [index, piece] of ROUTE_PIECES.entries()) {
      if (index > 0) await sleep(PIECE_GAP_MS);
      yield { kind: "model.stream.delta", content: piece };
    }
    yield { kind: "model.stream.completed", response };
  }
};

export const routeAgent = agent({
  id: "route-agent",
  name: "Route",
  model: MODEL_ID,
  instructions: 'Answer with exactly {"route":"fast"} or {"route":"slow"}.',
  memory: false
});

export const workflow = defineWorkflow({
  id: "router",
  name: "Router",
  steps: [
    inputStep("input"),
    agentStep("route", routeAgent),
    decisionStep("fast", { label: "Fast lane" }),
    decisionStep("slow", { label: "Slow lane" }),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "route"),
    workflowEdge("route", "fast", { kind: "branch", label: "route = fast", condition: { path: "output.content", equals: FAST_ROUTE } }),
    workflowEdge("route", "slow", { kind: "branch", label: "route = slow", condition: { path: "output.content", equals: SLOW_ROUTE } }),
    workflowEdge("fast", "final"),
    workflowEdge("slow", "final")
  ]
});

export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
