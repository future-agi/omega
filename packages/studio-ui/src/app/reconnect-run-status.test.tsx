// @vitest-environment jsdom
// A finished run never stays "waiting" after the connection comes back (help/known-issues, Studio: seen in Safari, true of
// any browser that misses the stream's final events). On every reconnect of the change stream, on the browser's `online`
// and when the page becomes visible again, the page reads again the status of every run it shows as running or waiting
// and applies it: the run shows finished and the "N waiting for you" count drops. Nothing is read while the stream stays
// connected, and nothing when no run is running or waiting.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STUDIO_CHANGE_SNAPSHOT, type StudioChangeRun, type StudioInterrupt, type StudioRunView, type StudioStreamHandlers
} from "@omega/studio-protocol/client";
import { ProjectProvider, useProject, useWaiting } from "../changes/ProjectProvider.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const held = vi.hoisted(() => ({
  handlers: undefined as unknown as { onFrame: (frame: { id?: string; event: string; data: string }) => void; onReconnect?: (attempt: number, error: unknown) => void },
  getRun: vi.fn(), gate: "ready"
}));

vi.mock("../connection/shared-stream.js", async (original) => ({
  ...await original<typeof import("../connection/shared-stream.js")>(),
  openSharedStream: (options: { handlers: StudioStreamHandlers }) => {
    held.handlers = options.handlers as typeof held.handlers;
    return { done: new Promise<void>(() => undefined), lastEventId: () => undefined, close: () => undefined };
  }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const api = { getRun: (id: string) => held.getRun(id), openStream: () => undefined };
  const connection = { api, call: <T,>(request: (client: typeof api) => T): T => request(api), streamGroup: (path: string) => path, report: () => undefined };
  return {
    ...await original<typeof import("../connection/ConnectionProvider.js")>(),
    useConnection: () => ({ connection, gate: { kind: held.gate }, epoch: 1 })
  };
});

const AT = "2026-11-19T10:00:00.000Z";
const LATER = "2026-11-19T10:05:00.000Z";
const run = (id: string, status: StudioChangeRun["status"]): StudioChangeRun => ({
  id, threadId: `thread_${id}`, entryId: "support", status, toolCallWaiting: false, attempt: 1, lastCheckpointId: "c1", updatedAt: AT
});
const thread = (id: string, runId: string, status: StudioChangeRun["status"]) => ({
  id, entryId: "support", name: id, metadata: {}, status: status === "waiting" ? "waiting" : "busy",
  runs: [{ id: runId, status, toolCallWaiting: false }], runCount: 1, lastRunId: runId, lastRunStatus: status, createdAt: AT, updatedAt: AT
});
const approval = (runId: string) => ({
  id: `i_${runId}`, runId, threadId: `thread_${runId}`, entryId: "support", workflowId: "support", kind: "approval", nodeId: "approve", label: null,
  key: "k", checkpointId: "c1", reason: "Approve?", status: "pending", createdAt: AT, updatedAt: AT
}) as unknown as StudioInterrupt;
const snapshot = (runs: StudioChangeRun[], interrupts: StudioInterrupt[]) => ({
  id: "epoch_1:1", event: STUDIO_CHANGE_SNAPSHOT,
  data: JSON.stringify({ kind: STUDIO_CHANGE_SNAPSHOT, epoch: "epoch_1", seq: 1, runs, threads: runs.map((item) => thread(`thread_${item.id}`, item.id, item.status)), interrupts })
});
const view = (id: string, status: StudioRunView["status"]) => ({ id, status, updatedAt: LATER, threadId: `thread_${id}` }) as unknown as StudioRunView;

let root: Root;
let host: HTMLElement;

function Probe(): null {
  const { project } = useProject();
  const { decisions } = useWaiting();
  host.dataset.waiting = String(decisions.length);
  host.dataset.statuses = Object.values(project.runs).map((item) => `${item.id}:${item.status}`).join(",");
  host.dataset.threads = Object.values(project.threads).map((item) => `${item.id}:${item.status}`).join(",");
  return null;
}
const flush = async () => { await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); }); };
async function start(runs: StudioChangeRun[], interrupts: StudioInterrupt[]): Promise<void> {
  act(() => { root.render(<ProjectProvider><Probe /></ProjectProvider>); });
  act(() => { held.handlers.onFrame(snapshot(runs, interrupts)); });
  await flush();
}
/** The stream drops, and its reader comes back on a stream that misses the run's final events (a heartbeat-only resume). */
async function dropAndReconnect(): Promise<void> {
  act(() => { held.handlers.onReconnect?.(1, new TypeError("network")); });
  act(() => { held.handlers.onFrame({ event: "studio.replayed", data: "{}" }); });
  await flush();
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  held.getRun.mockReset();
  held.gate = "ready";
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("a finished run after the connection comes back", () => {
  it("a run shown as waiting whose stream drops and reconnects after the run finished shows finished, and the waiting count drops", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve(view(id, "succeeded")));
    await start([run("run_1", "waiting")], [approval("run_1")]);
    expect([host.dataset.statuses, host.dataset.waiting]).toEqual(["run_1:waiting", "1"]);
    await dropAndReconnect();
    expect(held.getRun).toHaveBeenCalledWith("run_1");
    expect([host.dataset.statuses, host.dataset.waiting, host.dataset.threads]).toEqual(["run_1:succeeded", "0", "thread_run_1:idle"]);
  });

  it("the online and visibilitychange events trigger the same re-read", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve(view(id, id === "run_1" ? "succeeded" : "failed")));
    await start([run("run_1", "waiting"), run("run_2", "running"), run("run_3", "succeeded")], [approval("run_1")]);
    act(() => { window.dispatchEvent(new Event("online")); });
    await flush();
    expect(held.getRun.mock.calls.map(([id]) => id as string).sort()).toEqual(["run_1", "run_2"]);
    expect([host.dataset.statuses, host.dataset.waiting]).toEqual(["run_1:succeeded,run_2:failed,run_3:succeeded", "0"]);
    held.getRun.mockClear();
    await start([run("run_1", "waiting")], [approval("run_1")]);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(held.getRun).toHaveBeenCalledWith("run_1");
    expect([host.dataset.statuses, host.dataset.waiting]).toEqual(["run_1:succeeded", "0"]);
  });

  it("a run still waiting after reconnect stays waiting", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve(view(id, "waiting")));
    await start([run("run_1", "waiting")], [approval("run_1")]);
    await dropAndReconnect();
    expect(held.getRun).toHaveBeenCalledWith("run_1");
    expect([host.dataset.statuses, host.dataset.waiting]).toEqual(["run_1:waiting", "1"]);
  });

  it("makes no extra reads while connected and nothing is pending", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve(view(id, "succeeded")));
    await start([run("run_1", "waiting")], [approval("run_1")]);
    act(() => { held.handlers.onFrame(snapshot([run("run_1", "waiting")], [approval("run_1")])); });
    await flush();
    expect(held.getRun).not.toHaveBeenCalled();
    await start([run("run_1", "succeeded")], []);
    await dropAndReconnect();
    act(() => { window.dispatchEvent(new Event("online")); });
    await flush();
    expect(held.getRun).not.toHaveBeenCalled();
    // The same page, a run waiting again: a reconnect reads it (so the counts above are not a page that never reads).
    await start([run("run_1", "waiting")], [approval("run_1")]);
    await dropAndReconnect();
    expect(held.getRun).toHaveBeenCalledTimes(1);
  });

  it("reads again when the page is shown, not while it is hidden", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve(view(id, "succeeded")));
    await start([run("run_1", "waiting")], [approval("run_1")]);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(held.getRun).not.toHaveBeenCalled();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(host.dataset.statuses).toBe("run_1:succeeded");
  });

  it("keeps what the stream said when a read is older than it", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve({ ...view(id, "succeeded"), updatedAt: "2026-11-19T09:00:00.000Z" }));
    await start([run("run_1", "waiting")], [approval("run_1")]);
    await dropAndReconnect();
    expect(held.getRun).toHaveBeenCalledWith("run_1");
    expect([host.dataset.statuses, host.dataset.waiting]).toEqual(["run_1:waiting", "1"]);
  });

  it("reads again when the stream is opened again after the connection gate came back", async () => {
    held.getRun.mockImplementation((id: string) => Promise.resolve(view(id, "succeeded")));
    await start([run("run_1", "waiting")], [approval("run_1")]);
    held.gate = "stopped";
    act(() => { root.render(<ProjectProvider><Probe /></ProjectProvider>); });
    held.gate = "ready";
    act(() => { root.render(<ProjectProvider><Probe /></ProjectProvider>); });
    act(() => { held.handlers.onFrame({ event: "studio.replayed", data: "{}" }); });
    await flush();
    expect(held.getRun).toHaveBeenCalledWith("run_1");
    expect([host.dataset.statuses, host.dataset.waiting]).toEqual(["run_1:succeeded", "0"]);
  });
});
