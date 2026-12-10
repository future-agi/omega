// A LangGraph checkpoint is listed once. On a Python bridge thread Studio keeps more than one checkpoint of its own for a single
// native LangGraph checkpoint (update_state records an `after_superstep` and a `finished` row; a resume records the paused step
// again), and every one of them carries the same native row. The wire answers each native checkpoint once, newest Studio id first.
import { describe, expect, it } from "vitest";
import { langgraphHistoryRows } from "./mounts/langgraph/translate.js";

const native = (id: string) => ({ values: {}, next: [], tasks: [], metadata: {}, checkpoint: { checkpoint_id: id }, interrupts: [] });
const row = (id: string, phase: string, nativeId?: string) => ({ checkpoint: { id, phase }, runId: "r", ...(nativeId === undefined ? {} : { native: native(nativeId) }) });
const ids = (rows: readonly { checkpoint: { id: string } }[]) => rows.map(item => item.checkpoint.id);

describe("history rows that share a native checkpoint", () => {
  it("keep the newest Studio row of each native checkpoint", () => {
    const items = [row("u-fin", "finished", "N2"), row("u-after", "after_superstep", "N2"), row("w", "waiting"), row("a", "after_superstep", "N1")];
    expect(ids(langgraphHistoryRows(items))).toEqual(["u-fin", "a"]);
  });

  it("collapse a step a resume recorded again, wherever the twins sit in the page", () => {
    const items = [row("c", "after_superstep", "N3"), row("b2", "after_superstep", "N2"), row("w", "waiting"), row("b1", "after_superstep", "N2"), row("a", "after_superstep", "N1")];
    expect(ids(langgraphHistoryRows(items))).toEqual(["c", "b2", "a"]);
  });

  it("count the limit in distinct native checkpoints", () => {
    const items = [row("u-fin", "finished", "N2"), row("u-after", "after_superstep", "N2"), row("a", "after_superstep", "N1"), row("z", "after_superstep", "N0")];
    expect(ids(langgraphHistoryRows(items, 2))).toEqual(["u-fin", "a"]);
  });

  it("drop the rows of a native checkpoint a page already listed (the cursor's twins)", () => {
    const items = [row("u-after", "after_superstep", "N2"), row("a", "after_superstep", "N1")];
    expect(ids(langgraphHistoryRows(items, undefined, new Set(["N2"])))).toEqual(["a"]);
  });

  it("keep every row of a thread with no native rows", () => {
    const items = [row("w", "waiting"), row("a", "after_superstep"), row("a2", "after_superstep")];
    expect(ids(langgraphHistoryRows(items))).toEqual(["w", "a", "a2"]);
  });
});
