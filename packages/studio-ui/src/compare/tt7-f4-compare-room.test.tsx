// @vitest-environment jsdom
// Compare saved points gets room: on a two-column page (1280 px and wider) it takes the story's place, as wide as the
// story, so the map and its Map | Timing | History tabs stay in sight beside it; narrower it stays the drawer at the
// right. Its pickers stack one under another at the panel's full width, and each end says "From" or "To" once: its
// pickers read "Run" and "Saved point".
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
  "run-a": [cp("a1", 0, "2026-11-16T00:00:00Z"), cp("a2", 1, "2026-11-16T00:01:00Z")]
};
const runs = [{ id: "run-a", workflowId: "entry", traceId: "t", status: "succeeded" as const, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:01Z",
  lastCheckpointId: null, threadId: null, entryId: "entry" }];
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

describe("Compare saved points has room, beside the map", () => {
  it("takes the story's place from 1280 px, as wide as the story, so the map and its tabs stay in sight", async () => {
    const drawer = await mount();
    expect(drawer.style.left).toBe("240px");
    expect(drawer.style.width).toBe("700px");
    expect(drawer.style.right).toBe("auto");
  });

  it("stays the drawer at the right on a narrower window", async () => {
    wide = false;
    const drawer = await mount();
    expect(drawer.style.left).toBe("");
    expect(drawer.style.width).toBe("");
  });

  it("stacks its pickers one under another at the panel's full width", () => {
    const css = readFileSync(path.resolve("src/compare/compare.css"), "utf8").replace(/\s+/g, " ");
    // At every width, not only on a phone (a rule of its own, not one inside an @media block).
    expect(css).toMatch(/(?:^|\} )\.checkpoint-diff-pickers \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  });

  it("says From and To once each, and labels the pickers Run and Saved point, keeping each select's full name", async () => {
    const drawer = await mount();
    expect([...drawer.querySelectorAll("legend")].map((legend) => legend.textContent)).toEqual(["From", "To"]);
    expect([...drawer.querySelectorAll(".checkpoint-diff-pickers label")].map((label) => label.firstChild?.textContent)).toEqual(["Run", "Saved point", "Run", "Saved point"]);
    expect(drawer.querySelector('[data-testid="compare-from-run"]')!.getAttribute("aria-label")).toBe("From run");
    expect(drawer.querySelector('[data-testid="compare-to-checkpoint"]')!.getAttribute("aria-label")).toBe("To saved point");
    // The chosen run's whole name is on the select, for when the panel is narrow.
    expect(drawer.querySelector('[data-testid="compare-from-run"]')!.getAttribute("title")).toMatch(/^Entry · /);
  });
});
