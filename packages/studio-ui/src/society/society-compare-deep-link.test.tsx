// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi } from "vitest";
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { parseRoute } from "../router/routes.js";
import { SocietyEntryView } from "./SocietyEntryView.js";
import { loadDrawer } from "../app/drawer-load.test-helpers.js";

vi.mock("../connection/ConnectionProvider.js", () => {
  const api = {
    listRuns: async () => ({ runs: [], nextOffset: null }),
    checkpoints: async () => ({ items: [] }),
    getRun: async () => undefined,
    send: async () => undefined,
    checkpoint: async (runId: string, id: string): Promise<StudioCheckpointState> => ({
      runId, threadId: "thread-1",
      checkpoint: { id, superstep: 1, createdAt: "2026-11-16T00:00:00Z", state: { result: runId }, phase: "after_superstep",
        completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
    })
  };
  const connection = { api, call: <T,>(read: (client: typeof api) => Promise<T>) => read(api), subscribeIdentity: () => () => undefined };
  return { useConnection: () => ({ connection, epoch: 0, gate: { kind: "checking" } }), useOptionalConnection: () => undefined };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => loadDrawer("compare-run-checkpoints"));
it("reopens a linked checkpoint comparison on the first render of the Society workspace", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const previous = window.location.href;
  const noop = () => undefined;
  try {
    window.history.replaceState(null, "", "#/t/thread-1?run=run-b&cmp=run-a%2Cckpt-a%2Crun-b%2Cckpt-b");
    const route = parseRoute(window.location.hash);
    if (route.kind !== "thread") throw new Error("Expected a thread link");
    await act(async () => {
      root.render(<SocietyEntryView route={route} entryId="society" navigate={noop} theme="light" onThreadChange={noop} />);
      await vi.dynamicImportSettled();
    });

    const drawer = host.querySelector('[role="dialog"][aria-label="Compare checkpoints across runs"]');
    expect(drawer).not.toBeNull();
    const pick = (id: string) => drawer!.querySelector<HTMLSelectElement>(`[data-testid="compare-${id}"]`)?.value;
    expect([pick("left-run"), pick("left-checkpoint"), pick("right-run"), pick("right-checkpoint")])
      .toEqual(["run-a", "ckpt-a", "run-b", "ckpt-b"]);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    window.history.replaceState(null, "", previous);
  }
});
