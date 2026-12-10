// Compare from the Runs list after a delete and over a long run: a picked run that is deleted leaves the picks (no Compare
// of the 2 selected runs that does nothing), and Compare saved points on a run with more than one page of saved points
// starts at its first one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioRunView } from "@omega/studio-protocol/client";
import { RunsScreen, RunsSheet } from "./RunsSheet.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { parseRoute } from "../router/routes.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), writeLink: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));
vi.mock("../compare/write-link.js", () => ({ writeLink: h.writeLink }));

const ORIGINAL = "run_tt10orig_aaaa1111", FORK = "run_tt10fork_bbbb2222", LONE = "run_tt10lone_cccc3333";
const step = (nodeId: string, superstep: number) => ({ nodeId, superstep, kind: "tool", status: "succeeded", input: "alpha", output: null,
  startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:00.100Z" });
const view = (id: string, threadId: string, createdAt: string, extra: object = {}) => ({ id, workflowId: "wf", traceId: `trace-${id}`, entryId: "nested", threadId,
  status: "succeeded", createdAt, updatedAt: createdAt, steps: [step("input", 0), step("research", 1)], checkpoints: [], ...extra }) as unknown as StudioRunView;
const views: Record<string, StudioRunView> = {
  [ORIGINAL]: view(ORIGINAL, "thread-1", "2026-11-19T10:00:00.000Z"),
  [FORK]: view(FORK, "thread-1", "2026-11-19T10:05:00.000Z", { lineage: { relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-1", parentStep: 2,
    rootRunId: ORIGINAL, editedNodeIds: [], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:05:00.000Z" } }),
  [LONE]: view(LONE, "thread-2", "2026-11-19T10:07:00.000Z")
};
const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: views[id]!.createdAt, updatedAt: views[id]!.updatedAt,
  lastCheckpointId: null, threadId: views[id]!.threadId, entryId: "nested", project: null
});
const checkpoint = (id: string, superstep: number, at: string) => ({ checkpoint: { id, phase: "after_superstep", superstep, createdAt: at,
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} } });
// Newest first, as the server lists them.
const saved: Record<string, unknown[]> = {
  [ORIGINAL]: [checkpoint("cp-o-2", 1, "2026-11-19T10:00:00.200Z"), checkpoint("cp-o-1", 0, "2026-11-19T10:00:00.100Z")],
  [FORK]: [checkpoint("cp-f-2", 1, "2026-11-19T10:05:00.200Z"), checkpoint("cp-f-1", 0, "2026-11-19T10:05:00.100Z")],
  [LONE]: [checkpoint("cp-l-2", 1, "2026-11-19T10:07:00.200Z"), checkpoint("cp-l-1", 0, "2026-11-19T10:07:00.100Z")]
};
const thread = { id: "thread-1", entryId: "nested", name: "", metadata: {}, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:05:00.500Z",
  runs: [{ id: ORIGINAL, status: "succeeded", toolCallWaiting: false }, { id: FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" }] };
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input);
  if (init?.method === "DELETE") return new Response(JSON.stringify({ deleted: decodeURIComponent(url.pathname.split("/").at(-1)!) }), { status: 200, headers: { "content-type": "application/json" } });
  // LONE's saved points come in two pages, newest first: its first one is on the second page.
  if (decodeURIComponent(url.pathname) === `/studio/v1/runs/${LONE}/checkpoints`) {
    const body = url.searchParams.get("before") === "cp-l-2" ? { order: "newest_first", items: [saved[LONE]![1]], before: null }
      : { order: "newest_first", items: [saved[LONE]![0]], before: "cp-l-2" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const path = decodeURIComponent(url.pathname);
  if (path === "/studio/v1/runs") return json({ runs: [item(LONE), item(FORK), item(ORIGINAL)], total: 3, nextOffset: null });
  if (path === "/studio/v1/threads/thread-1") return json(thread);
  if (path === "/studio/v1/threads/thread-2") return json({ ...thread, id: "thread-2", runs: [{ id: LONE, status: "succeeded", toolCallWaiting: false }] });
  const points = /^\/studio\/v1\/runs\/([^/]+)\/checkpoints$/.exec(path);
  if (points !== null && Object.hasOwn(saved, points[1]!)) return json({ items: saved[points[1]!], nextBefore: null });
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(path);
  if (run !== null && Object.hasOwn(views, run[1]!)) return json(views[run[1]!]);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
const place = { hash: "#/runs" };
beforeEach(() => {
  // A row's open menu listens on the page for Esc and a press outside it.
  const listens = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal("document", listens); vi.stubGlobal("window", listens);
  h.openDrawer.mockClear(); h.writeLink.mockClear(); place.hash = "#/runs"; vi.stubGlobal("location", place); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const settle = async () => { for (let round = 0; round < 8; round++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };
const rowIndex = (id: string) => controls(host!.tree, "runs-row").findIndex((row) => (row.props as Record<string, unknown>)["data-run-id"] === id);
const FORK_PAIR = { left: { runId: ORIGINAL, checkpointId: "cp-o-2" }, right: { runId: FORK, checkpointId: "cp-f-2" } };

describe("Compare from the Runs list, fixed", () => {
  it("a deleted picked run leaves the picks, and Compare the 2 selected runs goes", async () => {
    host = new ActionHost(() => <RunsScreen navigate={() => undefined} />);
    await settle();
    controls(host.tree, "runs-select")[rowIndex(LONE)]!.props.onChange!({ target: { checked: true } } as never); host.render();
    controls(host.tree, "runs-select")[rowIndex(ORIGINAL)]!.props.onChange!({ target: { checked: true } } as never); host.render();
    expect(controls(host.tree, "runs-compare-picked")).toHaveLength(1);
    click(host, "run-actions", rowIndex(LONE));
    click(host, "run-delete");
    click(host, "run-delete-confirm");
    await settle();
    expect(rowIndex(LONE)).toBe(-1);
    expect(controls(host.tree, "runs-compare-picked")).toHaveLength(0);
    expect(String(controls(host.tree, "runs-add-selected")[0]!.props.children)).toBe("Add 1 selected to a review queue");
  });

  it("Compare saved points on a run with more than one page of them starts at its first", async () => {
    host = new ActionHost(() => <RunsScreen navigate={() => undefined} />);
    await settle();
    click(host, "run-actions", rowIndex(LONE));
    click(host, "runs-compare");
    await settle();
    expect(parseRoute(place.hash)).toMatchObject({ kind: "thread", threadId: "thread-2", runId: LONE,
      compare: { left: { runId: LONE, checkpointId: "cp-l-1" }, right: { runId: LONE, checkpointId: "cp-l-2" } } });
  });
});
void change;
