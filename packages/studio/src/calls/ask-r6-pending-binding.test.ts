import { expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import type { StudioAskedRunRecord } from "../runs/asked-run-store.js";
import { pendingAskedRuns } from "../threads/run-ask-inspection.js";

const run = { id: "parent", status: "running", workflowId: "desk" } as StudioRunView;
const at = (second: number) => new Date(Date.UTC(2026, 10, 28, 10, 0, second)).toISOString();
const log = (...events: JsonObject[]) => events.map((event, i) => ({ seq: i + 1, event }));
const begun = (id: string, second: number) => ({ kind: "workflow.started", workflowId: "desk", workflowRunId: id, timestamp: at(second) });
const start = (id: string, second: number, callId = "reused", nodeId = "desk", path: readonly string[] = []): JsonObject => ({ ...begun(id, second),
  kind: "studio.tool.started", nodeId, path: [...path], metadata: { toolCall: { callId, toolName: "ask_agent", source: "model", tag: null } }
});
const child = (id: string, second: number, runId = "parent", callId = "reused"): StudioAskedRunRecord => ({
  id, agentId: "vault", parentId: "parent", traceId: `trace_${id}`, askId: `handle_${id}`, startedAt: at(second), askedBy: { runId, callId, agentId: "desk" }
});

it("binds a retained child by start sequence in the latest root execution and ignores stale and foreign candidates", () => {
  const events = log(begun("first", 1), start("first", 2), begun("current", 3), start("current", 4),
    start("unrelated", 4), start("current", 4, "reused", "other-node", ["embedded"]));
  const held = child("run_current", 5);
  const children = [held, child("run_stale", 2), child("run_foreign", 5, "different-parent")];
  expect(pendingAskedRuns(run, events, children)).toEqual(new Map([[4, held]]));
  expect(pendingAskedRuns(run, events, [held], "not-the-logged-execution").size).toBe(0);
});

it("does not guess a child when two starts or two retained children could match the same model call ID", () => {
  const events = log(begun("current", 1), start("current", 2));
  const held = child("run_current", 4);
  expect(pendingAskedRuns(run, [...events, { seq: 3, event: start("current", 3) }], [held]).size).toBe(0);
  expect(pendingAskedRuns(run, [...events, { seq: 3, event: start("current", 3, "reused", "other-node") }], [held]).size).toBe(0);
  expect(pendingAskedRuns(run, events, [held, child("run_ambiguous", 3)]).size).toBe(0);
});
