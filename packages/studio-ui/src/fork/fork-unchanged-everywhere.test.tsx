// A fork whose edit changed nothing goes by "unchanged" wherever it is named or marked: the turn's lineage line, the map's
// card for the step it was forked at, the comparison with the run it came from (which names that run as the switcher does),
// and its row in the conversations list.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage, StudioRunView } from "@omega/studio-protocol/client";
import { RunCompareView } from "../compare/RunCompare.js";
import { mapOverlay } from "../graph/map-overlay.js";
import { runFromView } from "../run/run-model.js";
import { ForkEdit } from "../threads/EditedAt.js";
import { LineageNote } from "./LineageNote.js";

const reads = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../app/hooks.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../app/hooks.js")>(),
  useLoad: (key: string) => (reads.has(key) ? { state: "ready", value: reads.get(key) } : { state: "loading" }) }));
vi.mock("../connection/ConnectionProvider.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../connection/ConnectionProvider.js")>(),
  useOptionalConnection: () => ({ gate: { kind: "connecting" } }) }));

const lineage: StudioRunLineage = {
  relation: "fork", parentRunId: "parent", parentCheckpointId: "cp-1", parentStep: 2, rootRunId: "parent",
  editedNodeIds: ["research"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-16T00:00:02Z"
};
const step = (nodeId: string, superstep: number, output?: unknown) => ({
  nodeId, superstep, output, kind: "tool", status: "succeeded", input: null, startedAt: "2026-11-16T00:00:00Z", endedAt: "2026-11-16T00:00:01Z"
});
const checkpoint = (id: string) => ({ id, phase: "after_superstep", superstep: 1, matchedEdgeIds: [], state: { nodes: { research: { notes: "same" } }, state: {} } });
const parent = { id: "parent", status: "succeeded", threadId: null, createdAt: "2026-11-16T00:00:00Z", checkpoints: [checkpoint("cp-1")],
  nodes: {}, steps: [step("input", 0, { message: "Hello" }), step("research", 1, { notes: "same" })] } as unknown as StudioRunView;
const noop = { ...parent, id: "fork", status: "paused", lineage, checkpoints: [checkpoint("fork-cp")] } as unknown as StudioRunView;

beforeEach(() => {
  vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true) }) });
});
afterEach(() => { vi.unstubAllGlobals(); reads.clear(); });

describe("a fork that changed nothing", () => {
  it("is said unchanged on the turn's lineage line, not edited", () => {
    const html = renderToStaticMarkup(<LineageNote run={runFromView(noop)} openRun={() => undefined} parentNumber={2} unchanged />);
    expect(/edited/.test(html), "the lineage line claims an edit").toBe(false);
    expect(/· unchanged/.test(html), "the lineage line says the fork is unchanged").toBe(true);
    expect(/Branch 2/.test(html), "the lineage line names the source branch").toBe(true);
  });

  it("carries no edited mark on the map", () => {
    const none = { step: undefined, nodeId: undefined };
    expect([...(mapOverlay({ run: runFromView(noop), graph: undefined, selection: none, unchanged: true }).edited ?? [])], "a node is marked edited").toEqual([]);
    expect([...(mapOverlay({ run: runFromView(noop), graph: undefined, selection: none }).edited ?? [])], "an edited fork keeps its mark").toEqual(["research"]);
  });

  it("is compared with the branch it came from, named as the switcher names both", () => {
    const html = renderToStaticMarkup(<RunCompareView child={noop} state={{ kind: "ready", view: parent }} parentNumber={2} rawOpen={false} />);
    expect(html.includes("From: Branch 2"), "the source side names its branch").toBe(true);
    expect(html.includes("To: Fork of Branch 2 · unchanged"), "the fork side is named from its source").toBe(true);
    expect(/Original/.test(html), "the source side is called the original").toBe(false);
  });

  it("is said unchanged under its row in the conversations list, not edited at its step", () => {
    reads.set("run-edits:fork", noop);
    reads.set("run-edits:parent", parent);
    const html = renderToStaticMarkup(<ForkEdit runId="fork" parentNumber={2} />);
    expect(/>[^<]*(edited|changed at)/.test(html), "the row claims a step was edited").toBe(false);
    expect(html.includes("Fork of Branch 2 · unchanged"), "the row says the fork is unchanged, as its name does elsewhere").toBe(true);
    reads.set("run-edits:fork", { ...noop, checkpoints: [{ ...checkpoint("fork-cp"), state: { nodes: { research: { notes: "new" } }, state: {} } }] });
    expect(renderToStaticMarkup(<ForkEdit runId="fork" />).includes("Fork: notes changed at Research"), "a fork that changed something is named by what it changed").toBe(true);
  });
});
