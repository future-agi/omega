// The paused fork's lineage note shows the state edit it was made with: each changed field with its old and new value.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { runFromView } from "../run/run-model.js";
import { LineageNote } from "./LineageNote.js";
import { forgetStateEdits, rememberStateEdit } from "./state-edit-record.js";

const lineage = (editedNodeIds: string[], relation: StudioRunLineage["relation"] = "fork"): StudioRunLineage => ({
  relation, parentRunId: "parent", parentCheckpointId: "checkpoint", parentStep: 2,
  rootRunId: "parent", editedNodeIds, inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z"
});
const view = (value: StudioRunLineage) => ({ id: "child", status: "paused", threadId: null, checkpoints: [], steps: [], lineage: value }) as unknown as StudioRunView;
const render = (value: StudioRunLineage) => renderToStaticMarkup(<LineageNote run={runFromView(view(value))} openRun={() => undefined} parentNumber={1} />);
const plain = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
afterEach(() => forgetStateEdits());

describe("the lineage note of an edited fork", () => {
  it("shows each changed field with its value before and after the edit", () => {
    rememberStateEdit("child", { before: { state: { title: "Original title", notes: ["Seed note."] } }, after: { state: { title: "Edited title", notes: ["Seed note.", "added by hand"] } } });
    const html = render(lineage(["draft"]));
    expect(html).toContain('data-testid="lineage-edited"');
    expect(plain(html)).toContain("edited Draft");
    expect(plain(html)).toContain("state.title · Changed Before the edit Original title After the edit Edited title");
    expect(plain(html)).toContain("state.notes[1] · Added Before the edit Not present After the edit added by hand");
    expect(html).toContain('data-changed="true"');
  });
  it("says the state was edited when no node output was", () => {
    rememberStateEdit("child", { before: { state: { title: "A" } }, after: { state: { title: "B" } } });
    expect(plain(render(lineage([])))).toContain("· edited state");
  });
  it("shows nothing more for a fork made without a kept edit, or for a replay", () => {
    expect(render(lineage(["draft"]))).not.toContain("lineage-edited");
    rememberStateEdit("child", { before: { a: 1 }, after: { a: 2 } });
    expect(render(lineage([], "replay"))).not.toContain("lineage-edited");
  });
});
