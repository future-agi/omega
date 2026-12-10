// A forwarded token (an agent-as-tool child's, a team member's) reaches the step's model-stream hook with its
// namespace. Its live text is a `studio.model.delta` that names that namespace; the step's own text names none.
import { expect, it } from "vitest";
import type { AgentWorkflowStreamEvent } from "@omega/core";
import { studioCallStepHooks } from "./step-hooks.js";

const ctx = { workflow: { id: "w" }, workflowRunId: "r", traceId: "t", node: { id: "agent", kind: "agent" }, agent: { instructions: "go" }, runInput: { input: "hi" } } as never;
const piece = (text: string) => ({ kind: "model.stream.delta", content: text }) as never;
const deltas = (events: AgentWorkflowStreamEvent[]) => events.filter((event) => String(event.kind) === "studio.model.delta")
  .map((event) => (event as unknown as { metadata: { modelDelta: { text: string; ns?: string[]; turn: number } } }).metadata.modelDelta);
const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

it("a forwarded token's delta carries the namespace; the step's own token's carries none", async () => {
  const events: AgentWorkflowStreamEvent[] = [];
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => undefined });
  const options = hooks.agentRunOptions!(ctx) as { onModelStreamEvent: (event: unknown, context: unknown) => Promise<void> };
  const base = { runId: "run", model: "m", turn: 0 };
  await options.onModelStreamEvent(piece("own "), base);
  await options.onModelStreamEvent(piece("child "), { ...base, runId: "child", ns: ["tool:c1"] });
  await options.onModelStreamEvent(piece("more"), { ...base, runId: "child", ns: ["tool:c1"] });
  await options.onModelStreamEvent(piece("member"), { ...base, runId: "other", ns: ["member:m1"] });
  await settle();
  const all = deltas(events);
  expect(all.find((delta) => delta.text === "own ")).not.toHaveProperty("ns");
  expect(all.filter((delta) => delta.ns?.[0] === "tool:c1").map((delta) => delta.text).join("")).toBe("child more");
  expect(all.filter((delta) => delta.ns?.[0] === "member:m1").map((delta) => delta.ns)).toEqual([["member:m1"]]);
  expect(events.map((event) => String(event.kind)).filter((kind) => kind !== "studio.model.delta")).toEqual([]);
});
