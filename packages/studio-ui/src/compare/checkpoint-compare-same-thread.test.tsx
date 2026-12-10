import { renderToStaticMarkup } from "react-dom/server";
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const runs = [{ id: "run-a", threadId: "one" }, { id: "run-b", threadId: "one" }, { id: "run-c", threadId: "two" }];
const state = (runId: string, id: string, superstep = 0): StudioCheckpointState => ({ runId, threadId: null, checkpoint: {
  id, superstep, createdAt: "2026-11-16T00:00:00Z", state: {}, phase: "after_superstep", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

async function mount(right: string, ckpt: string) {
  const location = { hash: `#/e/entry?run=run-a&cmp=run-a%2Ca2%2C${right}%2C${ckpt}`, pathname: "/", search: "" };
  const replaceState = (_: unknown, __: string, url: string) => { location.hash = url.slice(url.indexOf("#")); };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location, history: { replaceState } }));
  const api = {
    checkpoint: async (runId: string, id: string) => state(runId, id),
    checkpoints: async (runId: string) => ({ items: runId === "run-a" ? [state(runId, "a1"), state(runId, "a2", 1)] : [state(runId, ckpt)] }),
    getRun: async () => undefined, listRuns: async () => ({ runs })
  };
  connectionState.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const Drawer = checkpointCompareDrawer.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId="one" focus={undefined} />);
  await host.settle();
  return host;
}
const value = (id: string) => controls(host!.tree, id)[0]?.props.value;

it("empties the right side for another thread and prompts for a pick", async () => {
  const panel = await mount("run-c", "c1");
  expect(value("compare-right-run")).toBe("run-c");
  change(panel, "compare-same-thread", "", true);
  await panel.settle();

  expect(value("compare-right-run")).toBe("");
  expect(value("compare-left-checkpoint")).toBe("a2");
  expect(value("compare-right-checkpoint")).toBe("");
  expect(renderToStaticMarkup(<>{controls(panel.tree, "compare-right-run")}</>)).not.toContain("run-c");
  const status = renderToStaticMarkup(<>{controls(panel.tree, "compare-right-cleared")}</>);
  expect(status).toContain('role="status"');
  expect(status).toContain("Choose a run from the left run&#x27;s chat.");
});

it("keeps a right checkpoint that belongs to the same thread", async () => {
  const panel = await mount("run-b", "b1");
  change(panel, "compare-same-thread", "", true);
  await panel.settle();

  expect(value("compare-right-run")).toBe("run-b");
  expect(value("compare-right-checkpoint")).toBe("b1");
  expect(controls(panel.tree, "compare-right-cleared")).toHaveLength(0);
});
