// The Events drawer's rows: what a mode frame shows, and "Parent only" hiding nested graphs' rows.
import { describe, expect, it } from "vitest";
import type { StudioModeFrame } from "@omega/studio-protocol/client";
import { eventRow, namespaceLabel, visibleRows } from "./events-model.js";

const frame = (mode: StudioModeFrame["mode"], ns: readonly string[] | null, data: StudioModeFrame["data"], seq = 1): StudioModeFrame =>
  ({ mode, runId: "run", seq, ns, data });

describe("events drawer rows", () => {
  it("name the event, node and namespace of each frame; parent only keeps the run's own graph and custom data", () => {
    const rows = [
      eventRow(frame("events", [], { kind: "workflow.step.started", nodeId: "input" }), 0),
      eventRow(frame("events", ["outer", "inner"], { kind: "workflow.step.started", nodeId: "note" }, 2), 1),
      eventRow(frame("custom", null, { name: "route.thinking", data: { lanes: 2 } }, 3), 2),
      eventRow(frame("messages", [], { nodeId: "route", text: "{\"route\":", model: "m", turn: 0, callId: "c" }, 4), 3),
      eventRow(frame("tasks", [], { nodeId: "charge", phase: "failed", attempt: 2, error: "declined" }, 5), 4)
    ];
    expect(rows.map((row) => [row.what, row.node, namespaceLabel(row.ns)])).toEqual([
      ["workflow.step.started", "input", ""], ["workflow.step.started", "note", "outer › inner"], ["custom route.thinking", null, "?"],
      ["messages", "route", ""], ["task failed", "charge", ""]
    ]);
    expect(rows[3]!.detail).toBe("{\"route\":");
    expect(rows[4]!.detail).toBe("attempt 2 · declined");
    expect(visibleRows(rows, true).map((row) => row.seq)).toEqual([1, 3, 4, 5]);
    expect(visibleRows(rows, false)).toHaveLength(5);
  });

  it("a messages frame that withdraws a draft says so, rather than reading as text kept off", () => {
    const withdrawn = eventRow(frame("messages", [], { nodeId: "echo", text: null, model: "m", turn: 0, callId: "c", retracted: true }, 6), 0);
    expect([withdrawn.what, withdrawn.node, withdrawn.detail]).toEqual(["messages", "echo", "(withdrawn: this call's earlier pieces were a draft)"]);
    expect(eventRow(frame("messages", [], { nodeId: "echo", text: null, model: "m", turn: 0, callId: "c" }, 7), 1).detail)
      .toBe("(text kept off: --content-lane=off)");
  });
});
