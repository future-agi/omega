// @vitest-environment jsdom
// Compare of two runs names each run in full on its From and To line (which wraps), so a run's name the select cuts short
// ("Branch 2 · Fork: content ch…") is readable whole; two points of one run need no run name.
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioCheckpointState, StudioRunView } from "@omega/studio-protocol/client";
import { CompareDrawer } from "./CompareDrawer.js";

vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const cp = (id: string, superstep: number, createdAt: string): StudioCheckpoint => ({
  id, superstep, createdAt, state: { count: superstep }, phase: "after_superstep", completedNodeIds: ["counter"], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
});
const checkpoints: Readonly<Record<string, readonly StudioCheckpoint[]>> = {
  "run-a": [cp("a1", 0, "2026-11-16T00:00:00Z"), cp("a2", 1, "2026-11-16T00:01:00Z")],
  "run-b": [cp("b1", 0, "2026-11-16T00:05:00Z"), cp("b2", 1, "2026-11-16T00:06:00Z")]
};
const runs = [{ id: "run-a", workflowId: "entry", traceId: "t", status: "succeeded" as const, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z",
  lastCheckpointId: null, threadId: null, entryId: "entry" }, { id: "run-b", workflowId: "entry", traceId: "t2", status: "failed" as const,
  createdAt: "2026-11-16T00:05:00Z", updatedAt: "2026-11-16T00:06:00Z", lastCheckpointId: null, threadId: null, entryId: "entry" }];
const api = {
  listRuns: vi.fn(async () => ({ runs, total: runs.length, nextOffset: null })),
  checkpoints: vi.fn(async (runId: string) => ({ order: "newest_first" as const, before: null,
    items: (checkpoints[runId] ?? []).map((checkpoint): StudioCheckpointState => ({ runId, threadId: null, checkpoint })) })),
  checkpoint: vi.fn(async (runId: string, id: string): Promise<StudioCheckpointState> => ({ runId, threadId: null, checkpoint: checkpoints[runId]!.find((item) => item.id === id)! })),
  getRun: vi.fn(async (runId: string) => ({ id: runId, checkpoints: [...(checkpoints[runId] ?? [])], steps: [] } as unknown as StudioRunView))
};

let wide = true;
let root: Root | undefined, box: HTMLElement | undefined;
beforeEach(() => {
  wide = true;
  connectionState.connection.call.mockImplementation((callback: (client: typeof api) => Promise<unknown>) => callback(api));
  window.location.hash = "#/e/entry?run=run-a";
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("1280") ? wide : false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => (wide ? 1440 : 1100) });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount()); box?.remove(); root = undefined; box = undefined;
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

/** The entry page's two columns, the story at 240..940 px (a rail beside it), and the drawer in the map pane. */
async function mount(): Promise<HTMLElement> {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const story = this.classList.contains("story-pane");
    return { left: story ? 240 : 0, width: story ? 700 : 0, top: 48, height: story ? 852 : 0, right: story ? 940 : 0, bottom: 900, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
  await act(async () => {
    root!.render(<main className="workspace-main"><div className="story-pane" /><div className="map-pane">
      <CompareDrawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId={undefined} focus={undefined} /></div></main>);
  });
  for (let round = 0; round < 3; round++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return box.querySelector<HTMLElement>('aside[role="dialog"]')!;
}

const line = (drawer: HTMLElement, end: "from" | "to") => drawer.querySelector(`[data-testid="checkpoint-compare-${end}"]`)?.textContent ?? "";

describe("Compare names each run in full", () => {
  it("puts each run's whole name on its From and To line when the runs differ", async () => {
    const drawer = await mount();
    const pick = drawer.querySelector<HTMLSelectElement>('[data-testid="compare-to-run"]')!;
    await act(async () => { pick.value = "run-b"; pick.dispatchEvent(new Event("change", { bubbles: true })); });
    for (let round = 0; round < 3; round++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const fromName = [...drawer.querySelector<HTMLSelectElement>('[data-testid="compare-from-run"]')!.options].find((option) => option.value === "run-a")!.textContent!;
    const toName = [...pick.options].find((option) => option.value === "run-b")!.textContent!;
    expect(toName).toContain("failed");
    expect(line(drawer, "from")).toContain(`From: ${fromName} · Step`);
    expect(line(drawer, "to")).toContain(`To: ${toName} · Step`);
  });

  it("names no run when both points are of one run", async () => {
    const drawer = await mount();
    expect(line(drawer, "from")).toMatch(/^From: Step \d/);
    expect(line(drawer, "to")).toMatch(/^To: Step \d/);
  });

  it("wraps a long From or To line", () => {
    const css = readFileSync(path.resolve("src/compare/compare.css"), "utf8").replace(/\s+/g, " ");
    expect(css).toMatch(/\.compare-panel-end \{[^}]*overflow-wrap: anywhere/);
  });
});
