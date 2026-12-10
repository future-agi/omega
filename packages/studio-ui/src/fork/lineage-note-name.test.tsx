import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { runFromView } from "../run/run-model.js";
import { LineageNote } from "./LineageNote.js";

const lineage: StudioRunLineage = {
  relation: "fork", parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "parent", editedNodeIds: ["route"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z"
};
const view = { id: "child", status: "paused", threadId: null, checkpoints: [], steps: [], lineage } as unknown as StudioRunView;

describe("the lineage note names the run it came from as the turn's switcher does", () => {
  it("says the branch it came from, not a run number", () => {
    const html = renderToStaticMarkup(<LineageNote run={runFromView(view)} openRun={() => undefined} parentNumber={1} />);
    expect(html).toContain("Fork of");
    expect(html).toContain("Branch 1");
    expect(html).not.toMatch(/a stateless run|\brun \d/);
  });

  it("falls back to the place on the thread when the turn gives no name", () => {
    const html = renderToStaticMarkup(<LineageNote run={runFromView(view)} openRun={() => undefined} />);
    expect(html).toContain("a stateless run");
  });

  it("names the steps it edited by their labels, as the fork's one name does", () => {
    const edited = { ...view, lineage: { ...lineage, editedNodeIds: ["research", "fetch_docs", "review:deep"] } } as StudioRunView;
    const text = renderToStaticMarkup(<LineageNote run={runFromView(edited)} openRun={() => undefined} parentNumber={1} />).replace(/<[^>]+>/g, "");
    expect(text).toContain("edited Research, Fetch docs, Deep");
    expect(text).not.toMatch(/\b(research|fetch_docs|review:deep)\b/);
  });
});
