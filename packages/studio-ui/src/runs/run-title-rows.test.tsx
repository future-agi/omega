// Render tests: the project page, the Runs sheet and the review queue's skipped list title a run by one rule (the run's own first
// input line, else the thread's own name, else "Run <short id>"; the reply is never the title), and each row is one link or button that opens the run.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue, type StudioRunListItem } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "../projects/ProjectScreen.js";
import { QueueReviewer } from "../annotation-queues/QueueReviewer.js";
import { RunsSheet } from "./RunsSheet.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), openRecord: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer, openRecordOver: h.openRecord }));

const CREATED = "2026-11-19T10:00:00.000Z";
const item = (id: string, extra: Partial<StudioRunListItem> = {}): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: CREATED, updatedAt: CREATED, lastCheckpointId: null,
  threadId: null, entryId: "support", project: "proj_1", ...extra
});
const NAMED = item("run_named_aaaa1111", { threadId: "thread-named" });
const MADE_UP = item("run_madeup_bbbb2222", { threadId: "thread-madeup" });
const BARE = item("run_bare_cccc3333", { threadId: null, entryId: null });
const LOOSE = item("run_loose_dddd4444", { threadId: null, entryId: "support" });
const RUNS = [NAMED, MADE_UP, BARE, LOOSE];
const INPUTS: Record<string, string | undefined> = { [NAMED.id]: "Where is my parcel?", [MADE_UP.id]: "Cancel my order", [BARE.id]: undefined, [LOOSE.id]: "Change my address" };
const REPLY = "REPLY-TEXT-NEVER-A-TITLE";
const EXPECTED: Record<string, string> = { [NAMED.id]: "Where is my parcel?", [MADE_UP.id]: "Cancel my order", [BARE.id]: "Run cccc3333", [LOOSE.id]: "Change my address" };
const THREAD_NAMES: Record<string, string> = { "thread-named": "Parcel chase", "thread-madeup": "Conversation 4" };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const viewOf = (run: StudioRunListItem) => ({
  ...run, startedAt: CREATED, endedAt: CREATED, output: REPLY, supersteps: 1, checkpoints: [],
  steps: INPUTS[run.id] === undefined ? [] : [{ nodeId: "input", kind: "agent", status: "succeeded", superstep: 0, startedAt: CREATED, endedAt: CREATED, input: INPUTS[run.id], output: REPLY }]
});
const PROJECT = { protocol: "studio-project/1", id: "proj_1", name: "Support", description: null, createdAt: CREATED, actor: "a", runCount: 4, lastRunAt: CREATED };
let claims: { status: number; body?: unknown }[] = [];
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") {
    const next = claims.shift();
    return next === undefined || next.body === undefined ? new Response(null, { status: 204 }) : json(200, next.body);
  }
  if (url.pathname === "/studio/v1/projects/proj_1") return json(200, PROJECT);
  if (url.pathname === "/studio/v1/projects") return json(200, { protocol: "studio-project/1", items: [PROJECT], nextCursor: null });
  if (url.pathname === "/studio/v1/runs") return json(200, { runs: RUNS, total: RUNS.length, nextOffset: null });
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (run !== null) { const found = RUNS.find((r) => r.id === run[1]); if (found !== undefined) return json(200, viewOf(found)); }
  const thread = /^\/studio\/v1\/threads\/([^/]+)$/.exec(url.pathname);
  if (thread !== null && THREAD_NAMES[thread[1]!] !== undefined) {
    return json(200, { id: thread[1], entryId: "support", name: THREAD_NAMES[thread[1]!], metadata: {}, status: "idle", runs: [] });
  }
  if (url.pathname === "/studio/v1/entries") return json(200, { entries: [{ id: "support", kind: "graph", label: "Support" }] });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 12; i++) await host!.settle(); };
const html = (node: ReactNode) => renderToStaticMarkup(node as ReactElement);

/** Every native link or button under `node`. */
function natives(node: ReactNode): ReactElement<{ href?: string; onClick?: () => void; "data-testid"?: string; tabIndex?: number }>[] {
  const found: ReactElement<{ href?: string; onClick?: () => void; "data-testid"?: string; tabIndex?: number }>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return;
    if (child.type === "a" || child.type === "button") found.push(child as never);
    found.push(...natives(child.props.children));
  });
  return found;
}
/** The one link or button of a row that holds the row's title: Enter on a native link or button opens it. */
function rowControl(row: ReactNode, title: string) {
  const holding = natives(row).filter((el) => html(el).includes(title));
  expect(holding, `a link or button holding "${title}"`).toHaveLength(1);
  const el = holding[0]!;
  expect(el.props.tabIndex === undefined || el.props.tabIndex >= 0).toBe(true);
  return el;
}
const opened = () => h.openDrawer.mock.calls.map((call) => call[2]);

beforeEach(() => { h.openDrawer.mockClear(); h.openRecord.mockClear(); claims = []; vi.stubGlobal("location", { hash: "" }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("project page rows", () => {
  const mountProject = async () => { host = new ActionHost(() => <ProjectScreen projectId="proj_1" navigate={vi.fn()} />); await settle(); };
  const rowOf = (id: string) => controls(host!.tree, "project-run").find((row) => (row.props as Record<string, unknown>)["data-run-id"] === id)!;
  it("titles each run by the rule", async () => {
    await mountProject();
    const titles = RUNS.map((r) => html(controls(rowOf(r.id), "project-run-title")[0]!).replace(/<[^>]+>/g, ""));
    expect(titles).toEqual(RUNS.map((r) => EXPECTED[r.id]));
  });
  it("makes a run with no thread or entry one button that opens the run", async () => {
    await mountProject();
    const own = natives(rowOf(BARE.id)).filter((el) => el.props["data-testid"] !== "project-run-copy");
    expect(own).toHaveLength(1);
    expect(own[0]!.type).toBe("button");
    own[0]!.props.onClick!();
    expect(opened()).toContain(BARE.id);
  });
  it("makes every other row one link or button holding its title", async () => {
    await mountProject();
    for (const run of RUNS) {
      const control = rowControl(rowOf(run.id), EXPECTED[run.id]!);
      if (control.type === "a") expect(control.props.href).toBeTruthy();
    }
  });
});

describe("Runs sheet rows", () => {
  const mountSheet = async () => { host = new ActionHost(() => <RunsSheet close={vi.fn()} />); await settle(); };
  it("titles each run by the rule and opens the run from the row", async () => {
    await mountSheet();
    const rows = controls(host!.tree, "runs-row");
    expect(rows.map((row) => html(row).replace(/<[^>]+>/g, " ").trim().split(/\s{2,}| (?=Support)/)[0])).toEqual(RUNS.map((r) => EXPECTED[r.id]));
    for (const run of RUNS) expect(rowControl(rows.find((r) => (r.props as Record<string, unknown>)["data-run-id"] === run.id)!, EXPECTED[run.id]!).type).toBe("button");
  });
});

describe("review queue skipped rows", () => {
  const queue = { id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null, createdAt: CREATED, actor: "n", counts: { pending: 4, done: 0 } } as StudioAnnotationQueue;
  const claimOf = (run: StudioRunListItem) => ({ status: 200, body: { protocol: "studio-annotation-queue/1", item: { id: `item_${run.id}`, runId: run.id, status: "pending", addedAt: CREATED, reviewedAt: null, reviewer: null }, run } });
  it("titles skipped runs by the rule and opens a run from its row", async () => {
    claims = RUNS.map(claimOf);
    host = new ActionHost(() => <QueueReviewer queue={queue} onBack={vi.fn()} />);
    await settle();
    click(host, "reviewer-claim"); await settle();
    for (let i = 0; i < RUNS.length; i++) { click(host, "reviewer-skip"); await settle(); }
    const list = controls(host.tree, "reviewer-skipped-list")[0]!;
    const items = html(list).match(/<li[\s\S]*?<\/li>/g) ?? [];
    expect(items.map((li) => RUNS.findIndex((r) => li.includes(EXPECTED[r.id]!)))).toEqual([0, 1, 2, 3]);
    const control = rowControl(list, EXPECTED[NAMED.id]!);
    control.props.onClick!();
    // Over the review, which stays as it is.
    expect(h.openRecord.mock.calls.map((call) => call[0])).toEqual([NAMED.id]);
  });
});
