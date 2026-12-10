// @vitest-environment jsdom
// R10 S4: the comparison drawer calls a conversation a chat everywhere, and its run options and notices carry no raw run id
// (the id stays behind Copy reference).
import type { StudioCheckpointState, StudioRunListItem } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { whenWords } from "./checkpoint-compare.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
const makeRun = (id: string, threadId: string | null, day: number): StudioRunListItem => ({ id, threadId, createdAt: `2026-11-${day}T10:00:00Z`,
  updatedAt: `2026-11-${day}T10:00:00Z`, workflowId: "entry", traceId: `trace-${id}`, entryId: "entry", project: null, lastCheckpointId: null, status: "succeeded" });
const runs = [makeRun("run-c", "thread_two", 18), makeRun("run-b", "thread-one", 17), makeRun("run-a", "thread-one", 16), makeRun("run-d", null, 15)];
const inputs: Record<string, string> = { "run-a": "alpha one", "run-b": "bravo two", "run-c": "charlie three", "run-d": "delta four" };
const turns: Record<string, number> = { "run-a": 1, "run-b": 2, "run-c": 1 };
const when = (id: string) => whenWords(runs.find((run) => run.id === id)!.createdAt);
const words = (id: string) => [turns[id] === undefined ? undefined : `Turn ${turns[id]}`, inputs[id], when(id)].filter((part) => part !== undefined).join(" · ");
const checkpoint = async (runId: string, id: string): Promise<StudioCheckpointState> => ({ runId, threadId: null, checkpoint: {
  id, superstep: id.endsWith("2") ? 1 : 0, createdAt: "2026-11-16T00:00:00Z", state: { input: id }, phase: "after_superstep",
  completedNodeIds: ["agent"], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
} });
let host: HTMLDivElement, root: Root;
const control = <T extends HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const select = (id: string) => control<HTMLSelectElement>(id)!;
const status = () => host.querySelector('[role="dialog"] [role="status"][data-testid="compare-filter-status"]');
const toggle = () => act(async () => { control("compare-same-thread")!.click(); });

async function open(hash: string, runId: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", hash);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const api = {
    checkpoint,
    checkpoints: async (id: string) => ({ items: await Promise.all([1, 2].map((n) => checkpoint(id, `${id.at(-1)}${n}`))) }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs, total: runs.length, nextOffset: null }),
    listThreads: async () => ({ threads: [
      { id: "thread-one", name: "Forecast", runs: [{ id: "run-a" }, { id: "run-b" }] },
      { id: "thread_two", name: "thread_two", runs: [{ id: "run-c" }] }
    ] }),
    send: async (_method: string, path: string) => ({ request: { input: { message: inputs[path.split("?")[0]!.split("/").at(-1)!] } } })
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  await act(async () => root.render(<Drawer close={() => undefined} entryId="entry" runId={runId} threadId={undefined} run={undefined} focus={undefined} />));
}
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

/** Every word a person can see or hear in the drawer: its text (option text included), aria-labels and titles. */
function said(): string[] {
  const dialog = host.querySelector('[role="dialog"]')!;
  const attributes = Array.from(dialog.querySelectorAll("[aria-label], [title]"), (node) => [node.getAttribute("aria-label"), node.getAttribute("title")]).flat();
  return [dialog.textContent ?? "", dialog.getAttribute("aria-label"), ...attributes].filter((text): text is string => text !== null);
}

it("names the filter Same chat only and says chat, not thread or conversation, in every word of the drawer", async () => {
  await open("#/e/entry?run=run-a&cmp=run-a%2Ca2%2Crun-c%2Cc2", "run-a");
  const box = control<HTMLInputElement>("compare-same-thread")!;
  expect(box.closest("label")?.textContent?.trim()).toBe("Same chat only");
  for (const text of said()) expect(text).not.toMatch(/thread|conversation/i);
  await toggle();
  expect(control("compare-right-cleared")?.textContent).toBe("Choose a run from the left run's chat.");
  for (const text of said()) expect(text).not.toMatch(/thread|conversation/i);
});

it("reads each run option as turn, input and time, with no chat name and no raw run id", async () => {
  await open("#/e/entry?run=run-a&cmp=run-a%2Ca2%2Crun-c%2Cc2", "run-a");
  for (const side of ["left", "right"]) {
    const options = Array.from(select(`compare-${side}-run`).options).filter((option) => option.value !== "");
    expect(options.map((option) => option.value)).toEqual(["run-c", "run-b", "run-a", "run-d"]);
    for (const option of options) {
      expect(option.text).toBe(words(option.value));
      expect(option.text).not.toContain(option.value);
    }
  }
  expect(words("run-d")).toBe(`delta four · ${when("run-d")}`);
});

it("names the cleared right run in its option words, with no raw id, when Same chat only clears it", async () => {
  await open("#/e/entry?run=run-a&cmp=run-a%2Ca2%2Crun-c%2Cc2", "run-a");
  expect(status()?.textContent).toBe("");
  await toggle();
  expect(status()?.textContent).toBe(`Right side cleared: Turn 1 · charlie three · ${when("run-c")} is on another chat.`);
  expect(status()?.textContent).not.toContain("run-c");
  expect(select("compare-left-run").value).toBe("run-a");
});

it("says chat when the left run has none", async () => {
  await open("#/e/entry?run=run-d&cmp=run-d%2Cd2%2Crun-a%2Ca2", "run-d");
  await toggle();
  expect(control("compare-right-cleared")?.textContent).toBe("The left run has no chat. Turn off Same chat only to choose a right run.");
  for (const text of said()) expect(text).not.toMatch(/thread|conversation/i);
});

it("keeps a linked run and checkpoint the list does not carry out of the option words", async () => {
  await open("#/e/entry?run=run-a&cmp=run-a%2Ca2%2Crun-gone%2Ccp-gone", "run-a");
  const run = Array.from(select("compare-right-run").options).find((option) => option.value === "run-gone")!;
  const saved = Array.from(select("compare-right-checkpoint").options).find((option) => option.value === "cp-gone")!;
  expect(run.text).not.toContain("run-gone");
  expect(saved.text).not.toContain("cp-gone");
});
