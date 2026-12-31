// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import { parseRoute } from "../router/routes.js";
import { SocietyEntryView } from "../society/SocietyEntryView.js";
import { TreeEntryView } from "../tree/TreeEntryView.js";
import { loadDrawer } from "./drawer-load.test-helpers.js";

vi.mock("../connection/ConnectionProvider.js", () => {
  const api = {
    listRuns: async () => ({ runs: [], nextOffset: null }),
    checkpoints: async () => ({ items: [] }),
    getRun: async () => undefined,
    send: async () => undefined,
    checkpoint: async (runId: string, id: string): Promise<StudioCheckpointState> => ({
      runId, threadId: "thread-1",
      checkpoint: { id, superstep: 1, createdAt: "2026-11-16T00:00:00Z", state: { result: `${runId}/${id}` }, phase: "after_superstep",
        completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
    })
  };
  const connection = { api, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api), subscribeIdentity: () => () => undefined };
  return { useConnection: () => ({ connection, epoch: 1, gate: { kind: "checking" } }), useOptionalConnection: () => undefined };
});

const noop = () => undefined;
beforeAll(() => loadDrawer("compare-run-checkpoints"));
it.each([
  { entryId: "tree", Screen: TreeEntryView },
  { entryId: "society", Screen: SocietyEntryView }
])("opens a $entryId comparison link without a separate page run", async ({ entryId, Screen }) => {
  const hash = "#/t/thread-1?cmp=run-a%2Cckpt-a%2Crun-b%2Cckpt-b";
  const previous = window.location.href;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: noop, removeEventListener: noop }));
  vi.stubGlobal("ResizeObserver", class { observe = noop; disconnect = noop; });
  try {
    window.history.replaceState(null, "", hash);
    const route = parseRoute(window.location.hash);
    if (route.kind !== "thread") throw new Error("Expected a thread link");
    expect(route.runId).toBeUndefined();
    await act(async () => {
      root.render(<Screen route={route} entryId={entryId} navigate={noop} theme="light" onThreadChange={noop} />);
      await vi.dynamicImportSettled();
    });

    const drawer = host.querySelector('[role="dialog"][aria-label="Compare checkpoints across runs"]');
    expect(drawer).not.toBeNull();
    const pick = (id: string) => drawer!.querySelector<HTMLSelectElement>(`[data-testid="compare-${id}"]`)?.value;
    expect([pick("left-run"), pick("left-checkpoint"), pick("right-run"), pick("right-checkpoint")])
      .toEqual(["run-a", "ckpt-a", "run-b", "ckpt-b"]);
    const comparison = drawer!.querySelector('[data-testid="checkpoint-compare-row"]')?.textContent;
    expect(comparison).toContain("run-a/ckpt-a");
    expect(comparison).toContain("run-b/ckpt-b");
    expect(window.location.hash).toBe(hash);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    window.history.replaceState(null, "", previous);
    vi.unstubAllGlobals();
  }
});
