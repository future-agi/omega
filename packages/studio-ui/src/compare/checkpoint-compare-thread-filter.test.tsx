// @vitest-environment jsdom
import type { StudioCheckpointState } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const baseHash = "#/e/entry?run=run-a";
const pairHash = `${baseHash}&cmp=run-a%2Ca2%2Crun-c%2Cc2`;
const runs = [{ id: "run-a", threadId: "one" }, { id: "run-b", threadId: "one" }, { id: "run-c", threadId: "two" }];
const checkpoint = async (runId: string, id: string): Promise<StudioCheckpointState> => ({ runId, threadId: null, checkpoint: {
  id, superstep: id.endsWith("2") ? 1 : 0, createdAt: "2026-11-16T00:00:00Z", state: { input: id }, phase: "after_superstep",
  completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`)!;
const select = (id: string) => control<HTMLSelectElement>(id);
const toggle = () => act(async () => { control("compare-same-thread").click(); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", pairHash);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint,
    checkpoints: async (runId: string) => ({ items: await Promise.all([1, 2].map((n) => checkpoint(runId, `${runId.at(-1)}${n}`))) }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId="run-a" threadId="one" run={undefined} focus={undefined} />));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("shows an empty right side without writing a self-comparison link", async () => {
  expect(control("checkpoint-compare-row")).not.toBeNull();
  const replace = vi.spyOn(window.history, "replaceState");
  await toggle();
  expect(select("compare-right-run").value).toBe("");
  expect(Array.from(select("compare-right-run").options, (option) => option.value)).toEqual(["", "run-a", "run-b"]);
  expect(select("compare-right-run").selectedOptions[0]?.text).toBe("Choose a run");
  expect(select("compare-right-checkpoint").value).toBe("");
  expect(select("compare-right-checkpoint").options).toHaveLength(0);
  expect(control("compare-right-writer")).toBeNull();
  expect(control("checkpoint-compare-row")).toBeNull();
  const prompt = host.querySelector('section[aria-label="Comparison"] [role="status"]');
  expect(prompt?.textContent).toBe("Choose a run from the left run's chat.");
  expect(window.location.hash).toBe(`${baseHash}&cmp=run-a%2Ca2%2C%2C`);
  expect(replace.mock.calls.map(([, , url]) => url)).toEqual([`/${baseHash}&cmp=run-a%2Ca2%2C%2C`]);
});

it("restores the exact cross-thread run and checkpoint after removing the filter", async () => {
  await toggle();
  await toggle();
  expect(select("compare-right-run").value).toBe("run-c");
  expect(select("compare-right-checkpoint").value).toBe("c2");
  expect(select("compare-left-checkpoint").value).toBe("a2");
  expect(control("checkpoint-compare-row")).not.toBeNull();
  expect(window.location.hash).toBe(pairHash);
});

it("keeps a replacement pick after removing the filter", async () => {
  await toggle();
  const right = select("compare-right-run");
  await act(async () => { right.value = "run-b"; right.dispatchEvent(new Event("change", { bubbles: true })); });
  const checkpoint = select("compare-right-checkpoint");
  await act(async () => { checkpoint.value = "b2"; checkpoint.dispatchEvent(new Event("change", { bubbles: true })); });
  await toggle();
  expect(right.value).toBe("run-b");
  expect(checkpoint.value).toBe("b2");
  expect(control("checkpoint-compare-row")).not.toBeNull();
  expect(window.location.hash).toBe(`${baseHash}&cmp=run-a%2Ca2%2Crun-b%2Cb2`);
});
