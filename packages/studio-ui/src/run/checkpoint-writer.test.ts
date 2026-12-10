// The writer of a checkpoint is what its PARENT scheduled next. The parent is the nearest earlier REAL native checkpoint
// (state.bridge.sdkCheckpoint present): the adapter's list is [...previous, ...mapped, terminal] and a paused run's
// terminal is synthetic (phase "waiting", next hard-coded ["agent"], no SDK checkpoint), so it is never a parent.
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { checkpointWriter, INPUT_NODE } from "./checkpoint-writer.js";

const real = { bridge: { sdkCheckpoint: { checkpointId: "sdk", threadId: "t", checkpointNs: "" } } };
const cp = (id: string, phase: string, nextNodeIds: string[], state: unknown = real) =>
  ({ id, phase, superstep: 0, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds, state });
const view = (checkpoints: unknown[]) => ({ steps: [], checkpoints }) as unknown as Pick<StudioRunView, "steps" | "checkpoints">;

describe("checkpointWriter", () => {
  it("is the parent's next, and the input node without a parent", () => {
    const run = view([cp("c0", "after_superstep", ["planner"]), cp("c1", "after_superstep", ["tools"])]);
    expect(checkpointWriter(run, 0, "messages")).toBe(INPUT_NODE);
    expect(checkpointWriter(run, 1, "messages")).toBe("planner");
  });

  it("after an interrupt and resume, the writer of the first new checkpoint is the last real checkpoint's next, not the waiting terminal's", () => {
    // mapped c0, mapped c1, the first run's synthetic waiting terminal (next ["agent"]), then the resume's mapped c2.
    const run = view([cp("c0", "after_superstep", ["planner"]), cp("c1", "after_superstep", ["tools"]),
      cp("w", "waiting", ["agent"], {}), cp("c2", "after_superstep", [])]);
    expect(checkpointWriter(run, 3, "messages")).toBe("tools");
  });

  it("skips failed and finished terminals the same way, but a real checkpoint of any phase is a parent", () => {
    expect(checkpointWriter(view([cp("c0", "after_superstep", ["planner"]), cp("f", "failed", ["agent"], {}), cp("c2", "after_superstep", [])]), 2, "messages")).toBe("planner");
    expect(checkpointWriter(view([cp("c0", "after_superstep", ["planner"]), cp("d", "finished", [], {}), cp("c2", "after_superstep", [])]), 2, "messages")).toBe("planner");
    // Defensive: the adapter never emits a waiting checkpoint that carries an SDK checkpoint, but a real one of any phase is a parent.
    expect(checkpointWriter(view([cp("c0", "after_superstep", ["planner"]), cp("p", "waiting", ["gate"]), cp("c2", "after_superstep", [])]), 2, "messages")).toBe("gate");
  });
});
