// @vitest-environment jsdom
import type { StudioCheckpoint, StudioEntry, StudioInfo, StudioRunView } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { App } from "./App.js";

// The whole page is drawn here; a busy machine needs more than the usual five seconds for it.
vi.setConfig({ testTimeout: 20_000 });

const link = "#/e/example?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1";
const at = "2026-11-16T00:00:00Z";
const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "Example", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const entry: StudioEntry = {
  id: "example", label: "Example", kind: "workflow", source: { module: "./example.ts", export: "default" },
  status: "ready", loadError: null, runnable: true, default: true, fingerprint: "sha256:fixture"
};
const checkpoint = (id: string): StudioCheckpoint => ({
  id, superstep: 0, phase: "after_superstep", createdAt: at, completedNodeIds: [], scheduledNodeIds: [],
  nextNodeIds: [], matchedEdgeIds: [], state: { id }
});
const run = (id: string, cp: string): StudioRunView => ({
  id, workflowId: entry.id, traceId: id, entryId: entry.id, threadId: null, status: "succeeded", createdAt: at,
  updatedAt: at, startedAt: at, endedAt: at, output: null, supersteps: 1, checkpoints: [checkpoint(cp)], steps: []
});
const runs = [run("run-a", "a1"), run("run-b", "b1")];

async function press(key: string): Promise<boolean> {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  return event.defaultPrevented;
}

it.each(["stopped", "inert"] as const)("ignores workspace shortcuts when the workspace is %s", async (state) => {
  const original = window.location.href;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const studio = new StudioConnection(window.location.origin, "x".repeat(43));
  let stopped = false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (stopped) throw new TypeError("Failed to fetch");
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/info")) return Response.json(info);
    if (path.endsWith("/entries/example")) return Response.json(entry);
    if (path.endsWith("/runs")) return Response.json({ runs, nextOffset: null });
    for (const view of runs) {
      const prefix = `/studio/v1/runs/${view.id}`;
      if (path === prefix) return Response.json(view);
      if (path === `${prefix}/checkpoints`) return Response.json({ items: [{ checkpoint: view.checkpoints[0] }] });
      if (path === `${prefix}/checkpoints/${view.checkpoints[0]!.id}`) return Response.json({ runId: view.id, checkpoint: view.checkpoints[0] });
    }
    return Response.json({ error: { code: "not_found", message: "No fixture for this request" } }, { status: 404 });
  }));
  try {
    window.history.replaceState(null, "", link);
    await act(async () => { root.render(<ConnectionProvider connection={studio}><App /></ConnectionProvider>); });
    // The agent's view first, then the drawer it opens: each is a chunk of its own.
    for (let chunk = 0; chunk < 2; chunk += 1) await act(async () => { await vi.dynamicImportSettled(); });
    const compare = host.querySelector('[aria-label="Compare checkpoints across runs"]')!;
    expect(compare).not.toBeNull();
    expect(window.location.hash).toBe(link);
    const view = compare.closest<HTMLElement>(".view")!;
    expect(view.hidden).toBe(false);

    if (state === "stopped") {
      stopped = true;
      await act(async () => { await studio.probe(); });
      expect(host.querySelector('[data-testid="gate"][data-gate="unreachable"]')).not.toBeNull();
      expect(view.hidden).toBe(true);
      host.querySelector<HTMLButtonElement>('[data-testid="gate-primary"]')!.focus();
    } else {
      view.setAttribute("inert", "");
      (document.activeElement as HTMLElement).blur();
    }
    expect(view.contains(document.activeElement)).toBe(false);
    expect(await press("Escape")).toBe(false);
    expect({ mounted: compare.isConnected, hash: window.location.hash }).toEqual({ mounted: true, hash: link });
    expect(await press("?")).toBe(false);

    if (state === "stopped") {
      stopped = false;
      await act(async () => { await studio.probe(); });
    } else view.removeAttribute("inert");
    expect(view.hidden).toBe(false);
    expect(compare.isConnected).toBe(true);
    expect(await press("Escape")).toBe(true);
    expect(compare.isConnected).toBe(false);
    expect(window.location.hash).toBe("#/e/example?run=run-a");
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
    window.history.replaceState(null, "", original);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
