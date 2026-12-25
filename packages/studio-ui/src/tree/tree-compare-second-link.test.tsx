// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { useRoute } from "../router/useRoute.js";
import { TreeEntryView } from "./TreeEntryView.js";
import { loadDrawer } from "../app/drawer-load.test-helpers.js";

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
  return { useConnection: () => ({ connection, epoch: 1, gate: { kind: "checking" } }) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noop = () => undefined;
function Page() {
  const [route, navigate] = useRoute();
  return route.kind === "home" ? null : <TreeEntryView route={route as GraphRoute} entryId="tree" navigate={navigate} theme="light" onThreadChange={noop} />;
}

beforeAll(() => loadDrawer("compare-run-checkpoints"));
it.each([
  { change: "page run", route: "#/t/thread-1?run=run-b", pair: ["run-b", "b2", "run-a", "a2"] },
  { change: "page kind", route: "#/e/tree?run=run-a", pair: ["run-a", "a2", "run-b", "b2"] }
])("keeps the second task-tree comparison link when $change changes in the same tab", async ({ route, pair }) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const previous = window.location.href;
  const drawer = () => host.querySelector('[role="dialog"][aria-label="Compare checkpoints across runs"]');
  const picks = () => ["left-run", "left-checkpoint", "right-run", "right-checkpoint"].map((id) =>
    drawer()?.querySelector<HTMLSelectElement>(`[data-testid="compare-${id}"]`)?.value);
  try {
    vi.stubGlobal("ResizeObserver", class { observe = noop; disconnect = noop; });
    window.history.replaceState(null, "", "#/t/thread-1?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1");
    await act(async () => {
      root.render(<StrictMode><Page /></StrictMode>);
      await vi.dynamicImportSettled();
    });
    expect(picks()).toEqual(["run-a", "a1", "run-b", "b1"]);

    const incoming = `${route}&cmp=${pair.join("%2C")}`;
    await act(async () => {
      window.history.pushState(null, "", incoming);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(window.location.hash).toBe(incoming);
    expect(picks()).toEqual(pair);
    expect(drawer()?.querySelector('[data-testid="checkpoint-compare-row"]')?.textContent).toContain(`${pair[0]}/${pair[1]}`);

    await act(async () => { drawer()?.querySelector<HTMLButtonElement>("[data-testid=checkpoint-compare-close]")?.click(); });
    expect(drawer()).toBeNull();
    expect(window.location.hash).toBe(route);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", previous);
  }
});
