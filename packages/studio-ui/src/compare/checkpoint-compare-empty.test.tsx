import { renderToStaticMarkup } from "react-dom/server";
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const connectionState = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connectionState }));

const kept: StudioCheckpointState = { runId: "run-a", threadId: null, checkpoint: { id: "a1", superstep: 0, createdAt: "2026-11-16T00:00:00Z",
  state: {}, phase: "after_superstep", completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: [] } };
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

it.each([["left", "right"], ["right", "left"]] as const)("reports an empty %s side when its run has no saved checkpoints", async (side, other) => {
  const location = { hash: "#/e/entry?run=run-a", pathname: "/", search: "" };
  const replaceState = (_: unknown, __: string, url: string) => { location.hash = url.slice(url.indexOf("#")); };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location, history: { replaceState } }));
  const api = {
    checkpoint: vi.fn(async (_runId: string, _checkpointId: string) => kept),
    checkpoints: async (runId: string) => ({ items: runId === "run-a" ? [kept] : [] }),
    getRun: async () => undefined, listRuns: async () => ({ runs: [{ id: "run-a", threadId: null }, { id: "empty-run", threadId: null }] })
  };
  connectionState.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  const Drawer = checkpointCompareDrawer.Drawer;
  host = new ActionHost(() => <Drawer close={() => undefined} entryId="entry" runId="run-a" run={undefined} threadId={undefined} focus={undefined} />);
  await host.settle();
  change(host, `compare-${side}-run`, "empty-run");
  await host.settle();

  expect(renderToStaticMarkup(<>{controls(host.tree, `compare-${side}-empty`)}</>)).toContain("No saved checkpoints for this run.");
  expect(renderToStaticMarkup(<>{host.tree}</>)).not.toContain(`Reading the ${side} checkpoint…`);
  expect(controls(host.tree, `compare-${other}-writer`)).toHaveLength(1);
  expect(api.checkpoint.mock.calls.map(([id]) => id)).not.toContain("empty-run");
});
