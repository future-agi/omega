// Runs names a run "Original" only when it has a fork to tell it from: a run with no branches carries no origin mark, so
// "Original" never stands beside "Branch 1 · Original" for two runs that are both plain originals.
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

const ORIGINAL = "run_tt9orig_aaaa1111", FORK = "run_tt9fork_bbbb2222", LONE = "run_tt9lone_cccc3333";
const step = (nodeId: string, superstep: number) => ({ nodeId, superstep, kind: "tool", status: "succeeded", input: "alpha", output: null,
  startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:00.100Z" });
const views: Record<string, StudioRunView> = {
  [ORIGINAL]: { id: ORIGINAL, workflowId: "wf", traceId: "trace-o", entryId: "nested", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.678Z", steps: [step("input", 0), step("research", 1)], checkpoints: [] } as unknown as StudioRunView,
  [FORK]: { id: FORK, workflowId: "wf", traceId: "trace-f", entryId: "nested", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:05:00.000Z", updatedAt: "2026-11-19T10:05:00.500Z", steps: [step("input", 0), step("research", 1)], checkpoints: [],
    lineage: { relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-1", parentStep: 2, rootRunId: ORIGINAL,
      editedNodeIds: [], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:05:00.000Z" } } as unknown as StudioRunView,
  [LONE]: { id: LONE, workflowId: "wf", traceId: "trace-l", entryId: "nested", threadId: "thread-2", status: "succeeded",
    createdAt: "2026-11-19T10:07:00.000Z", updatedAt: "2026-11-19T10:07:00.495Z", steps: [step("input", 0)], checkpoints: [] } as unknown as StudioRunView
};
const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: views[id]!.createdAt, updatedAt: views[id]!.updatedAt,
  lastCheckpointId: null, threadId: views[id]!.threadId, entryId: "nested", project: null
});
const thread = { id: "thread-1", entryId: "nested", name: "", metadata: {}, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:05:00.500Z",
  runs: [{ id: ORIGINAL, status: "succeeded", toolCallWaiting: false }, { id: FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" }] };
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const path = decodeURIComponent(url.pathname);
  if (path === "/studio/v1/runs") return json({ runs: [item(LONE), item(FORK), item(ORIGINAL)], total: 3, nextOffset: null });
  if (path === "/studio/v1/threads/thread-1") return json(thread);
  if (path === "/studio/v1/threads/thread-2") return json({ ...thread, id: "thread-2", runs: [{ id: LONE, status: "succeeded", toolCallWaiting: false }] });
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(path);
  if (run !== null && Object.hasOwn(views, run[1]!)) return json(views[run[1]!]);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const open = async () => {
  host = new ActionHost(() => <RunsSheet close={() => undefined} />);
  for (let round = 0; round < 8; round++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
  return host;
};

describe("Runs: Original only beside a fork", () => {
  it("gives a run with no branches no origin mark, and keeps Branch 1 · Original on a forked one", async () => {
    const sheet = await open();
    const rows = controls(sheet.tree, "runs-row").map((row) => renderToStaticMarkup(<>{row}</>));
    expect(rows).toHaveLength(3);
    expect(rows[0]).not.toContain("runs-row-origin");
    expect(text(rows[0]!)).not.toContain("Original");
    expect(text(rows[1]!)).toContain("Branch 2 · Fork");
    expect(text(rows[2]!)).toContain("Branch 1 · Original");
  });
});
