// The Runs list tells an original and its fork apart by title as well as by branch: the original keeps its input as its
// title ("alpha") and the fork reads "alpha (fork of Run 1)". Every row keeps its run number, a run of a turn with
// branches too, so the original stays "Run 1" and the fork is "Run 2".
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

const ORIGINAL = "run_tt8orig_aaaa1111", FORK = "run_tt8fork_bbbb2222";
const step = (nodeId: string, superstep: number) => ({ nodeId, superstep, kind: "tool", status: "succeeded", input: "alpha", output: null,
  startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:00.100Z" });
const views: Record<string, StudioRunView> = {
  [ORIGINAL]: { id: ORIGINAL, workflowId: "wf", traceId: "trace-o", entryId: "nested", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.678Z", steps: [step("input", 0), step("research", 1)], checkpoints: [] } as unknown as StudioRunView,
  [FORK]: { id: FORK, workflowId: "wf", traceId: "trace-f", entryId: "nested", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:05:00.000Z", updatedAt: "2026-11-19T10:05:00.500Z", steps: [step("input", 0), step("research", 1)], checkpoints: [],
    lineage: { relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-1", parentStep: 2, rootRunId: ORIGINAL,
      editedNodeIds: [], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:05:00.000Z" } } as unknown as StudioRunView
};
const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: views[id]!.createdAt, updatedAt: views[id]!.updatedAt,
  lastCheckpointId: null, threadId: "thread-1", entryId: "nested", project: null
});
const thread = { id: "thread-1", entryId: "nested", name: "", metadata: {}, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:05:00.500Z",
  runs: [{ id: ORIGINAL, status: "succeeded", toolCallWaiting: false }, { id: FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" }] };
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const path = decodeURIComponent(url.pathname);
  if (path === "/studio/v1/runs") return json({ runs: [item(FORK), item(ORIGINAL)], total: 2, nextOffset: null });
  if (path === "/studio/v1/threads/thread-1") return json(thread);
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

describe("Runs: an original and its fork read apart", () => {
  it("titles the fork by the run it came from, and the original by its input", async () => {
    const sheet = await open();
    const names = controls(sheet.tree, "runs-row-title").map((name) => text(renderToStaticMarkup(<>{name}</>)));
    expect(names).toEqual(["alpha (fork of Run 1)", "alpha"]);
  });

  it("keeps each row's run number, the original's Run 1 too", async () => {
    const sheet = await open();
    const labels = controls(sheet.tree, "runs-row-label").map((label) => text(renderToStaticMarkup(<>{label}</>)));
    expect(labels).toEqual(["Run 2", "Run 1"]);
    const rows = controls(sheet.tree, "runs-row").map((row) => text(renderToStaticMarkup(<>{row}</>)));
    expect(rows[0]).toContain("Branch 2 · Fork");
    expect(rows[1]).toContain("Branch 1 · Original");
  });
});
