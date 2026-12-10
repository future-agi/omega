// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const runs = [{ id: "run-a", threadId: null }, { id: "run-b", threadId: "thread-b" }];
const checkpoint = async (runId: string, id: string): Promise<StudioCheckpointState> => ({
  runId, threadId: runs.find((item) => item.id === runId)?.threadId ?? null,
  checkpoint: { id, phase: "after_superstep", superstep: 0, createdAt: "2026-11-16T00:00:00Z", state: { input: id },
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
});

let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(name: string) => host.querySelector<T>(`[data-testid="${name}"]`);
const toggle = () => act(async () => control("compare-same-thread")!.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint,
    checkpoints: async (runId: string) => ({ items: [await checkpoint(runId, `${runId}-1`)] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs, nextOffset: null }),
    listThreads: async () => ({ threads: [] })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each(["run-a", "run-b"])("excludes every right run when Left has no thread, preserving %s for later", async (rightRun) => {
  const baseHash = "#/e/entry?run=run-a";
  const pairHash = `${baseHash}&cmp=run-a%2Crun-a-1%2C${rightRun}%2C${rightRun}-1`;
  window.history.replaceState(null, "", pairHash);
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a"
    threadId={undefined} run={undefined} focus={undefined} />));
  const right = control<HTMLSelectElement>("compare-right-run")!;
  const rightCheckpoint = control<HTMLSelectElement>("compare-right-checkpoint")!;
  expect(right.value).toBe(rightRun);
  expect(control("checkpoint-compare-row")).not.toBeNull();

  await toggle();
  expect(Array.from(right.options).filter((option) => !option.disabled).map((option) => option.value)).toEqual([]);
  expect(right.value).toBe("");
  expect(rightCheckpoint.disabled).toBe(true);
  expect(control("compare-right-cleared")?.textContent).toMatch(/left run has no chat/i);
  expect(control("checkpoint-compare-row")).toBeNull();
  expect(window.location.hash).toBe(`${baseHash}&cmp=run-a%2Crun-a-1%2C%2C`);

  await toggle();
  expect(right.value).toBe(rightRun);
  expect(rightCheckpoint.value).toBe(`${rightRun}-1`);
  expect(control("checkpoint-compare-row")).not.toBeNull();
  expect(window.location.hash).toBe(pairHash);
});
