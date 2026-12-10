import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const checkpoint = vi.fn(async (runId: string, id: string): Promise<StudioCheckpointState> => ({
  runId, threadId: null, checkpoint: { id, superstep: 0, createdAt: "2026-11-16T00:00:00Z", state: {}, phase: "after_superstep",
    completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] }
}));
const api = { checkpoint, checkpoints: async () => ({ items: [] }), getRun: async () => undefined, listRuns: async () => ({ runs: [] }) };
let host: ActionHost | undefined;
const value = (id: string) => controls(host!.tree, id)[0]?.props.value;

afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each(["hashchange", "popstate"])("adopts a different linked pair on %s without echoing the drawer's own write", async (event) => {
  const location = { hash: "#/e/entry?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1", pathname: "/", search: "" };
  const replaceState = vi.fn((_: unknown, __: string, url: string) => { location.hash = url.slice(url.indexOf("#")); });
  const window = Object.assign(new EventTarget(), { location, history: { replaceState } });
  vi.stubGlobal("window", window);
  connectionState.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const Drawer = checkpointCompareDrawer.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId="thread-1" focus={undefined} />);
  await host.settle();
  expect(value("compare-right-checkpoint")).toBe("b1");

  location.hash = "#/e/entry?run=run-a&cmp=run-c%2Cc1%2Crun-d%2Cd1";
  window.dispatchEvent(new Event(event));
  await host.settle();
  expect(value("compare-left-run")).toBe("run-c");
  expect(value("compare-left-checkpoint")).toBe("c1");
  expect(value("compare-right-run")).toBe("run-d");
  expect(value("compare-right-checkpoint")).toBe("d1");
  expect(checkpoint).toHaveBeenCalledWith("run-c", "c1");
  expect(checkpoint).toHaveBeenCalledWith("run-d", "d1");
  expect(replaceState).not.toHaveBeenCalled();

  change(host, "compare-left-checkpoint", "c2");
  await host.settle();
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/#/e/entry?run=run-a&cmp=run-c%2Cc2%2Crun-d%2Cd1");
  expect(value("compare-left-checkpoint")).toBe("c2");
});
