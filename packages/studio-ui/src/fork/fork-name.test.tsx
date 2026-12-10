// A fork goes by what its edit changed: the edited fields and the step they belong to ("Fork: next changed at Route"),
// never a value it set, the same words in the versions switcher and in the comparison with the run it came from.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { RunCompareView } from "../compare/RunCompare.js";
import { turnsOf, versionName, type ConversationRun } from "../story/turn-model.js";
import { stateChanges } from "./StateChanged.js";
import { forkEdits } from "./fork-edits.js";
import { namesOf } from "./useBranchNames.js";

const lineage = (edited: string[]): StudioRunLineage => ({
  relation: "fork", parentRunId: "parent", parentCheckpointId: "cp-1", parentStep: 2, rootRunId: "parent",
  editedNodeIds: edited, inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z"
});
const step = (nodeId: string, superstep: number, output?: unknown) => ({
  nodeId, superstep, output, kind: "tool", status: "succeeded", input: null, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z"
});
const checkpoint = (id: string, route: unknown) => ({ id, phase: "after_superstep", superstep: 1, state: { nodes: { route }, state: {} } });
const parent = { id: "parent", status: "succeeded", threadId: "t", createdAt: "2026-11-16T00:00:00Z", checkpoints: [checkpoint("cp-1", { next: "left", stable: 1 })],
  steps: [step("input", 0, { message: "Hello" }), step("route", 1, { next: "left", stable: 1 })] } as unknown as StudioRunView;
const fork = (id: string, route: Record<string, unknown>) => ({ ...parent, id, lineage: lineage(["route"]),
  checkpoints: [checkpoint(`${id}-cp`, route)], steps: [step("input", 0, { message: "Hello" }), step("route", 1, route)] }) as unknown as StudioRunView;
const conversation = (views: StudioRunView[]): ConversationRun[] => views.map((view, at) => ({
  id: view.id, createdMs: at * 10, ...(view.lineage === undefined ? {} : {
    parentRunId: view.lineage.parentRunId, relation: view.lineage.relation, editedNodeIds: view.lineage.editedNodeIds,
    parentStep: view.lineage.parentStep, edits: stateChanges(view, parent)
  })
}));

beforeEach(() => {
  vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true) }) });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("a fork's name", () => {
  it("names a fork by the field its edit changed and the step it belongs to, never by the value it set", () => {
    const a = fork("fork-a", { next: "right", stable: 1 }), b = fork("fork-b", { next: "llamas", stable: 1 });
    const names = turnsOf(conversation([parent, a, b]))[0]!.versions.map((version) => versionName(version));
    expect(names).toEqual(["Original", "Fork: next changed at Route", "Fork: next changed at Route"]);
  });

  it("names every field an edit changed, and counts past two", () => {
    const c = fork("fork-c", { next: "a value far longer than the name has room for", stable: 2 });
    expect(versionName(turnsOf(conversation([parent, c]))[0]!.versions[1]!)).toBe("Fork: next and stable changed at Route");
    const d = fork("fork-d", { next: "x", stable: 2, extra: 1, more: 2 });
    expect(versionName(turnsOf(conversation([parent, d]))[0]!.versions[1]!)).toBe("Fork: next, stable +2 more changed at Route");
  });

  it("reads the same in the comparison as in the versions switcher", () => {
    const a = fork("fork-a", { next: "right", stable: 1 });
    const name = versionName(turnsOf(conversation([parent, a]))[0]!.versions[1]!);
    const html = renderToStaticMarkup(<RunCompareView child={a} state={{ kind: "ready", view: parent }} rawOpen={false} />);
    expect(html).toContain(`To: ${name.replaceAll("'", "&#x27;")}`);
  });

  it("falls back to the edited step's name, written the same way in both places, when the edit's values are not known", () => {
    const a = { ...fork("fork-a", { next: "right", stable: 1 }), checkpoints: [] } as StudioRunView;
    const name = versionName(turnsOf(conversation([parent, a]))[0]!.versions[1]!);
    expect(name).toBe("Fork: edited at Route");
    expect(renderToStaticMarkup(<RunCompareView child={a} state={{ kind: "ready", view: parent }} rawOpen={false} />)).toContain(`To: ${name}`);
  });

  it("names no input edit for a fork later in a graph with no input step, when the edit's values are not known", () => {
    const steps = (topic: string) => [{ ...step("route", 1, { next: "left" }), input: { topic } }];
    const original = { ...parent, steps: steps("cats") } as unknown as StudioRunView;
    const later = { ...original, id: "fork-d", lineage: lineage(["route"]), checkpoints: [], steps: steps("llamas") } as unknown as StudioRunView;
    expect(forkEdits(later, original)).toEqual([]);
  });

  it("names a fork that changed nothing from the branch it came from, marked unchanged", () => {
    const noop = fork("fork-n", { next: "left", stable: 1 });
    const name = namesOf({ threads: new Map([["t", [{ id: "parent" }, { id: "fork-n", parentRunId: "parent", relation: "fork" }]]]),
      views: new Map([["parent", parent], ["fork-n", noop]]) } as unknown as Parameters<typeof namesOf>[0]).get("fork-n")?.name;
    expect(name === "Branch 2 · Fork of Branch 1 · unchanged", "a no-op fork is named from its source and marked unchanged").toBe(true);
    expect(/edited/.test(name ?? ""), "a no-op fork does not claim a step was edited").toBe(false);
    const html = renderToStaticMarkup(<RunCompareView child={noop} state={{ kind: "ready", view: parent }} rawOpen={false} />);
    expect(/edited/.test(html), "the comparison does not claim a step was edited either").toBe(false);
  });
});
