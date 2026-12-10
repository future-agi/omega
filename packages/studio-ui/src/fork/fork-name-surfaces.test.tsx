// One fork, one name: the turn's branch switcher, the Runs list, the conversation history's groups and the Compare
// saved points pickers all call the same fork by the same words ("Branch 2 · Fork: title changed"), and its original
// "Branch 1 · Original".
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioRunView } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { RunsSheet } from "../runs/RunsSheet.js";
import { ThreadHistoryDrawer } from "../threads/ThreadHistoryDrawer.js";
import { CompareDrawer } from "../compare/CompareDrawer.js";
import { VersionsSwitcher } from "../story/VersionsSwitcher.js";
import { turnsOf } from "../story/turn-model.js";
import { forkEdits } from "./fork-edits.js";
import { branchName, runVersionName } from "./fork-name.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));

const ORIGINAL = "run_original_aaaa1111", FORK = "run_fork_bbbb2222";
const NEW_TITLE = "Billing service 2.4 release: invoices now support partial refunds";
const checkpoint = (id: string, superstep: number, phase: string, title: string, createdAt: string) => ({
  id, superstep, phase, createdAt, state: { nodes: {}, state: { title } }, completedNodeIds: [], scheduledNodeIds: [], nextNodeIds: [], matchedEdgeIds: []
});
const step = (nodeId: string, superstep: number) => ({
  nodeId, superstep, kind: "tool", status: "succeeded", input: { question: "Write a short release note" }, output: null,
  startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:01.000Z"
});
const views: Record<string, StudioRunView> = {
  [ORIGINAL]: {
    id: ORIGINAL, workflowId: "wf", traceId: "trace-o", entryId: "state-edit", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:01.000Z", startedAt: "2026-11-19T10:00:00.000Z", endedAt: null, output: null, supersteps: 2,
    steps: [step("input", 0), step("draft", 1), step("final", 2)],
    checkpoints: [checkpoint("cp-o-1", 1, "after_superstep", "Original title", "2026-11-19T10:00:00.500Z"),
      checkpoint("cp-o-2", 2, "finished", "Original title", "2026-11-19T10:00:01.000Z")]
  } as unknown as StudioRunView,
  [FORK]: {
    id: FORK, workflowId: "wf", traceId: "trace-f", entryId: "state-edit", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:05:00.000Z", updatedAt: "2026-11-19T10:05:01.000Z", startedAt: "2026-11-19T10:05:00.000Z", endedAt: null, output: null, supersteps: 2,
    steps: [step("input", 0), step("draft", 1), step("final", 2)],
    checkpoints: [checkpoint("cp-f-1", 1, "after_superstep", NEW_TITLE, "2026-11-19T10:05:00.500Z"),
      checkpoint("cp-f-2", 2, "finished", NEW_TITLE, "2026-11-19T10:05:01.000Z")],
    lineage: { relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-1", parentStep: 2, rootRunId: ORIGINAL,
      editedNodeIds: [], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:05:00.000Z" }
  } as unknown as StudioRunView
};
const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: views[id]!.createdAt, updatedAt: views[id]!.updatedAt,
  lastCheckpointId: null, threadId: "thread-1", entryId: "state-edit", project: null
});
const thread = {
  id: "thread-1", entryId: "state-edit", name: "", metadata: {}, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:05:01.000Z",
  runs: [{ id: ORIGINAL, status: "succeeded", toolCallWaiting: false }, { id: FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" }]
};
const saved = (runId: string, index: number) => ({ runId, threadId: "thread-1", checkpoint: views[runId]!.checkpoints[index] });
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const path = decodeURIComponent(url.pathname);
  if (path === "/studio/v1/runs") return json({ runs: [item(FORK), item(ORIGINAL)], total: 2, nextOffset: null });
  if (path === "/studio/v1/threads/thread-1") return json(thread);
  if (path === "/studio/v1/threads/thread-1/history") return json({ order: "newest_first", before: null, items: [saved(FORK, 1), saved(FORK, 0), saved(ORIGINAL, 1), saved(ORIGINAL, 0)] });
  const run = /^\/studio\/v1\/runs\/([^/]+)(\/checkpoints)?(?:\/([^/]+))?$/.exec(path);
  if (run !== null && Object.hasOwn(views, run[1]!)) {
    const view = views[run[1]!]!;
    if (run[2] === undefined) return json(view);
    if (run[3] === undefined) return json({ order: "newest_first", before: null, items: [...view.checkpoints].reverse().map((cp) => ({ runId: view.id, threadId: "thread-1", checkpoint: cp })) });
    const found = view.checkpoints.find((cp) => cp.id === run[3]);
    if (found !== undefined) return json({ runId: view.id, threadId: "thread-1", checkpoint: found });
  }
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
async function mount(view: () => ReturnType<typeof RunsSheet>): Promise<string> {
  host = new ActionHost(view);
  for (let round = 0; round < 6; round++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
  return renderToStaticMarkup(<>{host.tree}</>);
}

describe("one fork, one name on every surface", () => {
  it("names the fork the same in the branch switcher, the Runs list, the history groups and the Compare pickers", async () => {
    vi.stubGlobal("window", { location: { hash: "#/e/state-edit?run=run_fork_bbbb2222", pathname: "/", search: "" },
      history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined,
      matchMedia: (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }) });
    const edits = forkEdits(views[FORK], views[ORIGINAL]);
    const forkWords = runVersionName({ relation: "fork", editedNodeIds: [], fromStep: 2, edits });
    expect(forkWords).toBe("Fork: title changed");
    const name = `Branch 2 · ${forkWords}`, original = "Branch 1 · Original";

    // The conversation's branch switcher: "Branch 2 of 2" beside the fork's name.
    const [turn] = turnsOf([
      { id: ORIGINAL, createdMs: 0 },
      { id: FORK, createdMs: 1, parentRunId: ORIGINAL, relation: "fork", editedNodeIds: [], parentStep: 2, edits }
    ]);
    const switcher = text(renderToStaticMarkup(<VersionsSwitcher turn={turn!} version={turn!.versions[1]!} onPick={() => undefined} />));
    expect(switcher).toContain("Branch 2");
    expect(switcher).toContain(forkWords);

    // The Runs list.
    await mount(() => <RunsSheet close={() => undefined} />);
    const marks = controls(host!.tree, "runs-row-origin").map((mark) => text(renderToStaticMarkup(<>{mark}</>)));
    host!.unmount();
    expect(marks[0]).toContain(name);
    expect(marks[1]).toContain(original);

    // The conversation history's groups, one per branch.
    const history = await mount(() => <ThreadHistoryDrawer close={() => undefined} entryId="state-edit" runId={FORK} run={undefined} threadId="thread-1" focus={undefined} />);
    host!.unmount();
    const headings = [...history.matchAll(/<h3[^>]*history-turn-title[^>]*>([\s\S]*?)<\/h3>/g)].map((match) => text(match[1]!));
    expect(headings[0]).toContain(`Turn 1 · ${name}`);
    expect(headings[1]).toContain(`Turn 1 · ${original}`);

    // The Compare saved points pickers.
    const compare = await mount(() => <CompareDrawer close={() => undefined} entryId="state-edit" runId={FORK} run={undefined} threadId="thread-1" focus={undefined} />);
    const option = (id: string) => text(new RegExp(`<option value="${id}"[^>]*>([\\s\\S]*?)</option>`).exec(compare)?.[1] ?? "");
    expect(option(FORK)).toContain(name);
    expect(option(ORIGINAL)).toContain(original);
  });

  it("names a fork by its fields and step alone, never a value, on every surface alike", () => {
    const fork = (key: string, value: unknown) => branchName({ relation: "fork", number: 2, editedNodeIds: ["config"], edits: [{ key, value }] }, 2);
    expect(fork("config.apiKey", "sk-fixture-value")).toBe("Branch 2 · Fork: apiKey changed at Config");
    expect(fork("db_password", "hunter2-fixture")).toBe("Branch 2 · Fork: db_password changed at Config");
    expect(fork("title", "Release 2.4")).toBe("Branch 2 · Fork: title changed at Config");
    expect(fork("config", { apiKey: "sk-fixture-nested" })).toBe("Branch 2 · Fork: config changed at Config");
    expect(fork("count", { total: 3 })).toBe("Branch 2 · Fork: count changed at Config");
    expect(branchName({ relation: "as-written", number: 1 }, 2)).toBe("Branch 1 · Original");
    expect(branchName({ relation: "as-written", number: 1 }, 1)).toBe("Original");
  });
});
