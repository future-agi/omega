// The Runs list calls a fork's run by its branch ("Branch 2 · Fork: …"), as the thread and its history do, beside its
// run number (tt8-runs-fork-title.test.tsx: every run keeps its number); and a run's time is its run time: the time it sat paused before Continue is said
// apart ("58.3 s waiting for you"), never added to the run's own.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioRunView } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));

const ORIGINAL = "run_original_aaaa1111", FORK = "run_fork_bbbb2222";
const checkpoint = (id: string, superstep: number, title: string) => ({
  id, superstep, phase: "after_superstep", createdAt: "2026-11-19T10:00:00.500Z", state: { nodes: {}, state: { title } }, completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
});
const step = (nodeId: string, superstep: number) => ({ nodeId, superstep, kind: "tool", status: "succeeded", input: { question: "Write a note" }, output: null,
  startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:00.100Z" });
const views: Record<string, StudioRunView> = {
  [ORIGINAL]: { id: ORIGINAL, workflowId: "wf", traceId: "trace-o", entryId: "nested", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.678Z", steps: [step("input", 0), step("draft", 1)],
    checkpoints: [checkpoint("cp-o-1", 1, "Original title")] } as unknown as StudioRunView,
  [FORK]: { id: FORK, workflowId: "wf", traceId: "trace-f", entryId: "nested", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:05:00.000Z", updatedAt: "2026-11-19T10:05:58.500Z", steps: [step("input", 0), step("draft", 1)],
    checkpoints: [checkpoint("cp-f-1", 1, "New title")],
    lineage: { relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-1", parentStep: 2, rootRunId: ORIGINAL,
      editedNodeIds: [], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:05:00.000Z" } } as unknown as StudioRunView
};
const totals = (runId: string, agentMs: number, humanWaitMs: number) => ({
  runId, status: "succeeded", live: false, startedAt: null, endedAt: null, wallMs: agentMs + humanWaitMs, agentMs, humanWaitMs, idleMs: 0, waits: humanWaitMs > 0 ? 1 : 0,
  modelCalls: 0, toolCalls: 0, models: [], tokens: { input: 0, output: 0, reasoning: 0, total: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }, steps: []
});
const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: views[id]!.createdAt, updatedAt: views[id]!.updatedAt,
  lastCheckpointId: null, threadId: "thread-1", entryId: "nested", project: null
});
const thread = { id: "thread-1", entryId: "nested", name: "", metadata: {}, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:05:58.500Z",
  runs: [{ id: ORIGINAL, status: "succeeded", toolCallWaiting: false }, { id: FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" }] };
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const path = decodeURIComponent(url.pathname);
  if (path === "/studio/v1/runs") return json({ runs: [item(FORK), item(ORIGINAL)], total: 2, nextOffset: null });
  if (path === "/studio/v1/threads/thread-1") return json(thread);
  if (path === `/studio/v1/runs/${FORK}/totals`) return json(totals(FORK, 200, 58_300));
  if (path === `/studio/v1/runs/${ORIGINAL}/totals`) return json(totals(ORIGINAL, 678, 0));
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(path);
  if (run !== null && Object.hasOwn(views, run[1]!)) return json(views[run[1]!]);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true }, capabilities: ["run-totals"] }; } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

describe("Runs: a fork by its branch, with its run time", () => {
  it("names each run of a turn with branches by its branch, beside its run number", async () => {
    host = new ActionHost(() => <RunsSheet close={() => undefined} />);
    for (let round = 0; round < 8; round++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
    const rows = controls(host.tree, "runs-row").map((row) => text(renderToStaticMarkup(<>{row}</>)));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Branch 2 · Fork");
    expect(rows[1]).toContain("Branch 1 · Original");
    expect(controls(host.tree, "runs-row-label").map((label) => text(renderToStaticMarkup(<>{label}</>)))).toEqual(["Run 2", "Run 1"]);
  });

  it("shows a fork's run time without the time it sat paused, and says the wait apart", async () => {
    host = new ActionHost(() => <RunsSheet close={() => undefined} />);
    for (let round = 0; round < 8; round++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
    const rows = controls(host.tree, "runs-row").map((row) => text(renderToStaticMarkup(<>{row}</>)));
    expect(rows[0]).not.toContain("58.5 s");
    expect(rows[0]).toContain("Succeeded · 0.2 s");
    const waits = controls(host.tree, "runs-row-wait").map((wait) => text(renderToStaticMarkup(<>{wait}</>)));
    expect(waits).toEqual(["58.3 s waiting for you"]);
    expect(rows[1]).toContain("Succeeded · 0.7 s");
    expect(rows[1]).not.toContain("waiting for you");
  });
});
