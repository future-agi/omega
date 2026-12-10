// A step that ran more than once in a turn (a loop's check, run each time round) has a row per run, and each row stands
// for its own run: selecting the first run's row selects the step at which the step view reads that run's record, never
// the newest run's, and only that row reads as selected. With no step selected the step view reads the newest run, and
// so only the newest row reads as selected; at a step before the node first ran, no row does.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { nodeRecord, occurrenceStep, recordOccurrence } from "../node-panel/node-record.js";
import { stepCheckpoints } from "../run/run-model.js";
import { stepRows } from "./step-rows.js";
import { StepsGroup } from "./StepsGroup.js";

const step = (nodeId: string, kind: string, status: string, superstep: number, extra: Record<string, unknown> = {}) =>
  ({ nodeId, kind, status, superstep, startedAt: "2026-10-31T10:00:00.000Z", endedAt: "2026-10-31T10:00:01.000Z", input: null, ...extra });
const cp = (id: string, phase: StudioCheckpoint["phase"], superstep: number): StudioCheckpoint => ({
  id, phase, superstep, createdAt: "2026-10-31T10:00:00.000Z", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { at: id }
});
const graph = { nodes: [
  { id: "input", kind: "input", label: null }, { id: "draft", kind: "agent", label: "Draft reply" }, { id: "check", kind: "tool", label: "Check reply" }
] } as unknown as StudioGraphDocument;
// The check ran twice: its first run answered (too long, so the draft went round again), its second failed.
const checkpoints = [cp("c0", "after_superstep", 0), cp("c1", "after_superstep", 1), cp("c2", "after_superstep", 2), cp("c3", "after_superstep", 3), cp("c4", "failed", 4)];
const ran = {
  status: "failed", checkpoints,
  steps: [
    step("input", "input", "succeeded", 0, { input: { message: "Where is my order?" } }),
    step("draft", "agent", "succeeded", 1, { output: "Your order A-1001 left the depot on Monday and should arrive by Thursday at the latest." }),
    step("check", "tool", "succeeded", 2, { input: { words: 16 }, output: { ok: false, note: "too long" } }),
    step("draft", "agent", "succeeded", 3, { output: "Your order arrives Thursday." }),
    step("check", "tool", "failed", 4, { input: { words: 4 }, error: "The checker timed out" })
  ]
} as unknown as StudioRunView;
const rows = stepRows({ view: ran, graph, totals: undefined, decisions: [] });
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const render = (selectedOccurrence?: number) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <StepsGroup runId="run_1" agent="Support" rows={rows} totals={undefined} view={ran} running={false} level="answers" changed=""
      selectedNodeId="check" selectedOccurrence={selectedOccurrence} onSelectNode={() => undefined} />
  </ConnectionProvider>
);
const selectedRows = (html: string) => html.match(/<li [^>]*data-selected="true"[^>]*>/g) ?? [];

describe("a step that ran more than once in a turn", () => {
  it("has a row per run, each with its own occurrence", () => {
    expect(rows.filter((row) => row.nodeId === "check").map((row) => [row.occurrence, row.status])).toEqual([[1, "done"], [2, "failed"]]);
  });

  it("marks only the run the selected step shows as selected, never every row of the node", () => {
    const first = selectedRows(render(1));
    expect(first).toHaveLength(1);
    expect(first[0]).toContain('data-step-node="check"');
    expect(first[0]).toContain('data-status="done"');
  });

  it("marks only the newest run as selected when no step is selected (the step view reads the newest then)", () => {
    const newest = selectedRows(render(undefined));
    expect(newest).toHaveLength(1);
    expect(newest[0]).toContain('data-step-node="check"');
    expect(newest[0]).toContain('data-status="failed"');
  });

  it("marks no row when the selected step comes before the node first ran (the step view says it has not run then)", () => {
    expect(selectedRows(render(0))).toHaveLength(0);
    expect(recordOccurrence(ran, "check", checkpoints[1]!)).toBeUndefined();
  });

  it("selects, for an earlier run, the step at which the step view reads that run's record, and none for the newest", () => {
    const strip = stepCheckpoints(ran);
    const first = occurrenceStep(ran, strip, "check", 1);
    expect(first).toBe(2);
    expect(nodeRecord(ran, "check", strip[first!])?.output).toEqual({ ok: false, note: "too long" });
    expect(recordOccurrence(ran, "check", strip[first!]!)).toBe(1);
    // The newest run is what the step view reads with no step selected: the row selects no step.
    expect(occurrenceStep(ran, strip, "check", 2)).toBeUndefined();
    expect(nodeRecord(ran, "check", undefined)?.error).toBe("The checker timed out");
    expect(recordOccurrence(ran, "check", strip.at(-1)!)).toBe(2);
    // A run of the node with no checkpoint before its next run cannot be told apart by a step: none is offered.
    expect(occurrenceStep(ran, [checkpoints[0]!, checkpoints[4]!], "check", 1)).toBeUndefined();
    expect(occurrenceStep(ran, strip, "lookup", 1)).toBeUndefined();
    expect(occurrenceStep(undefined, strip, "check", 1)).toBeUndefined();
  });
});
