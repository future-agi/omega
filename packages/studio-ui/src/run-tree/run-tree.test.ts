// A thread's run tree: forks and replays indented under the run they came from, roots in start order.
import { describe, expect, it } from "vitest";
import { relationMark, runTree } from "./run-tree.js";

describe("run tree", () => {
  it("indents forks and replays under their parent, in start order; a parent not on the thread makes a root", () => {
    const rows = runTree([
      { id: "a" }, { id: "b", parentRunId: "a", relation: "fork" as const }, { id: "c" }, { id: "d", parentRunId: "b", relation: "replay" as const },
      { id: "e", parentRunId: "a", relation: "replay" as const }, { id: "f", parentRunId: "gone", relation: "fork" as const },
      { id: "g", parentRunId: "elsewhere", relation: "copy" as const }
    ]);
    expect(rows.map((row) => `${row.id}:${row.depth}`)).toEqual(["a:0", "b:1", "d:2", "e:1", "c:0", "f:0", "g:0"]);
    expect([relationMark("fork")?.glyph, relationMark("replay")?.glyph, relationMark(undefined)]).toEqual(["⑂", "↻", undefined]);
  });

  it("lists every run once even if lineage loops", () => {
    expect(runTree([{ id: "a", parentRunId: "b", relation: "fork" as const }, { id: "b", parentRunId: "a", relation: "fork" as const }]).map((row) => row.id))
      .toEqual(["a", "b"]);
  });
});
