// @vitest-environment jsdom
// Thread state history tells a fork's saved points from the original's: the point where the fork's edit was applied
// says "Edited <field>" in its line, and a turn's Finished point says it is the turn's end state, after its last step.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpointState, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import { ThreadHistoryDrawer } from "./ThreadHistoryDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
const h = vi.hoisted(() => {
  const state = { api: {} as Record<string, unknown> };
  return Object.assign(state, { value: { connection: { call: (work: (api: unknown) => unknown) => work(state.api) }, epoch: 1, gate: { kind: "ready" } } });
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => h.value, useLive: () => true }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { threads: { "thread-one": { lastRunId: "run-b", lastRunStatus: "running",
  runs: [{ id: "run-a", status: "succeeded" }, { id: "run-b", status: "succeeded" }] } }, runs: {} } }) }));

function saved(id: string, runId: string, minute: number, superstep: number, completed: string[], next: string[], content: string | undefined, phase = "after_superstep"): StudioCheckpointState {
  const state = { input: { topic: "refunds" }, ...(content === undefined ? {} : { nodes: { research: { content } } }) };
  return { runId, threadId: "thread-one", checkpoint: {
    id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), superstep, phase,
    state, completedNodeIds: completed, scheduledNodeIds: next, nextNodeIds: next, matchedEdgeIds: []
  } } as StudioCheckpointState;
}
const turn = (runId: string, start: number, content: string) => [
  saved(`${runId}-done`, runId, start + 4, 2, ["input", "research", "final"], [], content, "finished"),
  saved(`${runId}-final`, runId, start + 3, 2, ["final"], [], content),
  saved(`${runId}-research`, runId, start + 2, 1, ["research"], ["final"], content),
  saved(`${runId}-input`, runId, start + 1, 0, ["input"], ["research"], undefined)
];
const page: StudioHistoryPage = { order: "newest_first", before: null, items: [...turn("run-b", 10, "EDITED_BY_ME"), ...turn("run-a", 0, "first")] };
const lineage = { relation: "fork", parentRunId: "run-a", parentCheckpointId: "run-a-research", parentStep: 2, rootRunId: "run-a",
  editedNodeIds: ["research"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-01-01T00:10:00.000Z" };
const viewOf = (runId: string) => ({ id: runId, runId, steps: [], ...(runId === "run-b" ? { lineage } : {}),
  checkpoints: page.items.filter((item) => item.runId === runId).map((item) => item.checkpoint).reverse() }) as unknown as StudioRunView;

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  h.api = { threadHistory: async () => page, getRun: async (runId: string) => viewOf(runId), entryGraph: async () => ({ nodes: [] }),
    getThread: async () => ({ id: "thread-one", runs: [{ id: "run-a", relation: null, parentRunId: null }, { id: "run-b", relation: "fork", parentRunId: "run-a" }] }) };
  window.location.hash = "#/t/thread-one?run=run-b&step=2";
  container = document.createElement("div"); document.body.append(container);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

async function settle() { for (let pass = 0; pass < 12; pass++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }
// The newest turn (the fork, run-b) is the first group; the original (run-a) the second.
const lines = (runId: "run-a" | "run-b") => [...container!.querySelectorAll<HTMLElement>("section.history-turn")[runId === "run-b" ? 0 : 1]!
  .querySelectorAll<HTMLElement>("summary")].map((summary) => summary.textContent ?? "");
const mount = async () => {
  root = createRoot(container!);
  act(() => root!.render(<ThreadHistoryDrawer close={() => undefined} entryId="nested" runId="run-b" run={viewOf("run-b") as never} threadId="thread-one" focus={undefined} />));
  await settle();
};

describe("a fork's saved points in History", () => {
  it("marks the fork's edited point with the field it changed, and only that point", async () => {
    await mount();
    const fork = lines("run-b"), original = lines("run-a");
    const research = fork.find((line) => line.includes("After Research"))!;
    expect(research).toContain("◆ Edited content");
    const summary = [...container!.querySelectorAll<HTMLElement>("summary")].find((item) => item.textContent === research)!;
    expect(summary.getAttribute("title"), "the line's whole text on hover").toBe(research);
    expect(fork.filter((line) => line.includes("Edited"))).toHaveLength(1);
    expect(original.some((line) => line.includes("Edited")), "the original's points carry no edit mark").toBe(false);
    expect(research).not.toBe(original.find((line) => line.includes("After Research")));
  });
});

describe("a turn's Finished point", () => {
  it("says it is the turn's end state after its last step, and that it holds the same values as that step", async () => {
    await mount();
    const finished = [...container!.querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"]')]
      .filter((details) => details.querySelector("summary")?.textContent?.startsWith("Finished") === true);
    expect(finished).toHaveLength(2);
    for (const details of finished) {
      expect(details.querySelector('[data-testid="history-finished-note"]')?.textContent).toBe("The turn's end state, saved after Final: the same values as After Final.");
    }
  });
});
