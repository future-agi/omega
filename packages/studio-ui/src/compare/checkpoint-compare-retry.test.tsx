import { StudioClientError, type StudioCheckpointState } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const context = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => context }));

let host: ActionHost | undefined;
const html = (id: string) => renderToStaticMarkup(<>{controls(host!.tree, id)}</>);
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); vi.useRealTimers(); });

async function refreshWith(error: Error, times = 1) {
  vi.useFakeTimers();
  context.epoch = 1;
  const failures = Array.from({ length: times }, () => error);
  const snapshot = (runId: string, id: string): StudioCheckpointState => ({
    runId, threadId: null, checkpoint: { id, superstep: 0, createdAt: "2026-11-16T00:00:00Z", phase: "after_superstep",
      state: { value: `${runId}-epoch-${context.epoch}` }, completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
  });
  const checkpoint = vi.fn(async (runId: string, id: string) => {
    if (context.epoch === 2 && runId === "left" && failures.length > 0) throw failures.shift();
    return snapshot(runId, id);
  });
  const api = {
    checkpoint,
    checkpoints: async (id: string) => ({ items: [snapshot(id, `c-${id}`)] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs: [] })
  };
  const location = { hash: "#/e/entry?run=left&cmp=left%2Cc-left%2Cright%2Cc-right", pathname: "/", search: "" };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location, history: { replaceState: vi.fn() } }));
  context.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const Drawer = checkpointCompareDrawer.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="left" run={undefined} threadId={undefined} focus={undefined} />);
  await host.settle();
  expect(html("checkpoint-compare-row")).toContain("left-epoch-1");
  context.epoch = 2;
  host.render();
  await host.settle();
  return () => checkpoint.mock.calls.filter(([id]) => id === "left").length;
}

it("keeps the stale comparison after a transport failure and retries on the same ready epoch", async () => {
  const leftReads = await refreshWith(new TypeError("Failed to fetch"));
  expect(leftReads()).toBe(2);
  expect(html("checkpoint-compare-row")).toContain("left-epoch-1");
  expect(html("compare-stale")).toContain("Showing the last loaded comparison");

  await vi.advanceTimersToNextTimerAsync();
  await host!.settle();
  expect(leftReads()).toBe(3);
  expect(html("checkpoint-compare-row")).toContain("left-epoch-2");
  expect(controls(host!.tree, "compare-stale")).toHaveLength(0);
});

it.each([401, 403, 404, 410])("discards the old comparison without retrying after status %s", async (status) => {
  const leftReads = await refreshWith(new StudioClientError(status, "invalid_request", "Read refused"));
  expect(controls(host!.tree, "checkpoint-compare-row")).toHaveLength(0);
  expect(controls(host!.tree, "compare-stale")).toHaveLength(0);
  await vi.runAllTimersAsync();
  expect(leftReads()).toBe(2);
});

it("stops retrying a read that keeps failing and says it could not be read", async () => {
  const leftReads = await refreshWith(new TypeError("Failed to fetch"), 100);
  await vi.runAllTimersAsync();
  await host!.settle();
  expect(leftReads()).toBeLessThanOrEqual(6);
  expect(controls(host!.tree, "compare-stale")).toHaveLength(0);
  expect(html("compare-left-missing")).toContain("could not be read");
});
