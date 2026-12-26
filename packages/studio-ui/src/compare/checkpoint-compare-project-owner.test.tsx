// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConnectionProvider, useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { deferred } from "../presets/actions.test-helpers.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const Drawer = checkpointCompareDrawer.Drawer;
function Page() {
  const { gate } = useConnection();
  return <>
    <output>{gate.kind === "ready" ? gate.info.project?.name : gate.kind}</output>
    <Drawer close={() => undefined} entryId="entry" runId="left" threadId={undefined} run={undefined} focus={undefined} />
  </>;
}

it.each(["reconnect", "ready probe", "api replacement"])("drops old project comparison reads and previews on %s", async (change) => {
  const reads = deferred<void>(), info = deferred<void>();
  let name = "Original", online = true;
  const fetchFixture = async (input: string) => {
    const url = new URL(input);
    const project = name;
    if (url.pathname === "/studio/v1/info") {
      if (!online) throw new TypeError("Failed to fetch");
      if (change === "api replacement" && project === "Replacement") await info.promise;
      return Response.json({ supported: ["1.0"], project: { name: project, source: "manifest", entries: 1, loadErrors: 0 } });
    }
    if (project === "Replacement") await reads.promise;
    const ids = ["left", "right", `${project.toLowerCase()}-only`];
    if (url.pathname === "/studio/v1/runs") return Response.json({ runs: ids.map((id) => ({ id, threadId: null })), nextOffset: null });
    const [, , , , runId, endpoint, id] = url.pathname.split("/");
    if (runId === undefined) return new Response(null, { status: 404 });
    if (endpoint === undefined) return Response.json({ id: runId, threadId: null,
      ...(url.searchParams.has("include") ? { request: { input: { message: `${project} preview` } } } : {}) });
    const state: StudioCheckpointState = { runId, threadId: null, checkpoint: { id: id ?? `c-${runId}`, superstep: 0,
      createdAt: "2026-11-16T00:00:00Z", phase: "after_superstep", state: { value: `${project} ${runId} value` },
      completedNodeIds: [`${project} node`], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] } };
    return Response.json(id === undefined ? { items: [state] } : state);
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchFixture);
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  const connection = new StudioConnection("http://127.0.0.1", undefined);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const previous = window.location.href;
  const row = () => host.querySelector('[data-testid="checkpoint-compare-row"]')?.textContent;
  const options = () => host.querySelector('[data-testid="compare-left-run"]')?.textContent;
  const stale = () => host.querySelector('[data-testid="compare-stale"]');
  const checkpointOptions = () => host.querySelector('[data-testid="compare-left-checkpoint"]')?.textContent;
  try {
    window.history.replaceState(null, "", "#/e/entry?run=left&cmp=left%2Cc-left%2Cright%2Cc-right");
    await connection.probe();
    const originalApi = connection.api, originalEpoch = connection.epoch;
    await act(async () => { root.render(<ConnectionProvider connection={connection}><Page /></ConnectionProvider>); });
    expect(row()).toContain("Original left value");
    expect(options()).toContain("Original preview");
    expect(host.querySelector('[data-testid="compare-left-run"] option[value="original-only"]')).not.toBeNull();
    expect(checkpointOptions()).toContain("Original node");

    if (change === "reconnect") {
      online = false;
      await act(async () => { connection.networkGone(); await connection.probe(); });
      expect(row()).toContain("Original left value");
      expect(stale()).not.toBeNull();
      online = true;
    }
    name = "Replacement";
    if (change === "api replacement") {
      await act(async () => { void connection.useKey("fixture-key"); });
      expect(connection.api).not.toBe(originalApi);
      expect(host.querySelector("output")?.textContent).toBe("Original");
      // Until the server has answered for the other key, the page is as it was.
      expect(row()).toContain("Original left value");
      await act(async () => { info.resolve(); await connection.probe(); });
      expect(host.querySelector("output")?.textContent).toBe("Replacement");
    } else {
      await act(async () => { if (change === "reconnect") connection.networkBack(); await connection.probe(); });
      expect(connection.api).toBe(originalApi);
      expect(host.querySelector("output")?.textContent).toBe("Replacement");
    }
    expect(connection.epoch).toBe(originalEpoch + (change === "reconnect" ? 1 : 0));
    expect(row()).toBeUndefined();
    expect(stale()).toBeNull();
    expect(options()).not.toContain("Original preview");
    expect(host.querySelector('[data-testid="compare-left-run"] option[value="original-only"]')).toBeNull();
    expect(checkpointOptions()).not.toContain("Original node");

    await act(async () => { info.resolve(); reads.resolve(); await connection.probe(); });
    expect(row()).toContain("Replacement left value");
    expect(options()).toContain("Replacement preview");
    expect(options()).not.toContain("Original preview");
    expect(checkpointOptions()).toContain("Replacement node");
  } finally {
    await act(async () => { root.unmount(); info.resolve(); reads.resolve(); });
    host.remove();
    window.history.replaceState(null, "", previous);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
