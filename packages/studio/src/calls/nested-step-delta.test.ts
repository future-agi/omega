// A step inside a nested Studio run names that run's namespace on its own live text, so two steps with one id in
// different runs stay apart; a top-level step names none.
import { afterEach, expect, it } from "vitest";
import type { AgentWorkflowStreamEvent, TraceEvent } from "@omega/core";
import { studioCallStepHooks } from "./step-hooks.js";
import { tapStudioSubgraphs, trackStudioRun } from "../stream/modes/subgraph-tap.js";

const piece = (text: string) => ({ kind: "model.stream.delta", content: text }) as never;
const ctxOf = (workflowRunId: string) => ({ workflow: { id: "w" }, workflowRunId, traceId: "t", node: { id: "agent", kind: "agent" }, agent: { instructions: "go" }, runInput: { input: "hi" } }) as never;
const deltas = (events: AgentWorkflowStreamEvent[]) => events.filter((event) => String(event.kind) === "studio.model.delta")
  .map((event) => (event as unknown as { metadata: { modelDelta: { text: string; ns?: string[] } } }).metadata.modelDelta);
const settle = () => new Promise((resolve) => setTimeout(resolve, 120));
let untrack: (() => void) | undefined;
afterEach(() => { untrack?.(); untrack = undefined; });

it("a nested run's step tags its own text with the run's namespace; a top-level step does not", async () => {
  const trace = { record: async (_event: TraceEvent) => undefined } as never;
  tapStudioSubgraphs(trace);
  untrack = trackStudioRun("root", { emit: async () => undefined } as never);
  await (trace as { record: (event: TraceEvent) => Promise<void> }).record({
    kind: "workflow.started", runId: "child", timestamp: new Date().toISOString(), data: { parentWorkflowRunId: "root", parentNodeId: "outer" }
  } as unknown as TraceEvent);
  const events: AgentWorkflowStreamEvent[] = [];
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => undefined });
  const context = { runId: "run", model: "m", turn: 0 };
  const inChild = hooks.agentRunOptions!(ctxOf("child")) as { onModelStreamEvent: (event: unknown, context: unknown) => Promise<void> };
  const atTop = hooks.agentRunOptions!(ctxOf("root")) as { onModelStreamEvent: (event: unknown, context: unknown) => Promise<void> };
  await inChild.onModelStreamEvent(piece("nested "), context);
  await atTop.onModelStreamEvent(piece("top"), { ...context, runId: "run2" });
  await settle();
  const all = deltas(events);
  expect(all.find((delta) => delta.text === "nested ")?.ns).toEqual(["outer"]);
  expect(all.find((delta) => delta.text === "top")).not.toHaveProperty("ns");
});
