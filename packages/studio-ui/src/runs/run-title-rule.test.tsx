// One title rule for a run row, and one control per row that opens the run, on the project page, the Runs sheet and the review queue's
// skipped list. Rule: the run's own first input line; else the thread's own name; else "Run <short id>". The reply is never the title.
// The pure rule and the hook are read from the new ./run-title.js. The render tests of the three surfaces are in run-title-rows.test.tsx.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue, type StudioRunListItem } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ProjectScreen } from "../projects/ProjectScreen.js";
import { QueueReviewer } from "../annotation-queues/QueueReviewer.js";
import { RunsSheet } from "./RunsSheet.js";
import { runTitleOf, useRunRowTitles } from "./run-title.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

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

beforeEach(() => { h.openDrawer.mockClear(); claims = []; vi.stubGlobal("location", { hash: "" }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("the pure title rule", () => {
  const shortId = "run_x_12345678abcd";
  it("takes the run's own first input line first, so two turns of one conversation read apart, else the thread's own name", () => {
    expect(runTitleOf({ thread: { id: "thread-1", name: "Parcel chase" }, firstInput: "Where is it?", runId: shortId })).toBe("Where is it?");
    expect(runTitleOf({ thread: { id: "thread-1", name: "Parcel chase" }, firstInput: "", runId: shortId })).toBe("Parcel chase");
  });
  it("takes the first input line when the thread has only a made-up name or no thread", () => {
    expect(runTitleOf({ thread: { id: "thread-1", name: "Conversation 3" }, firstInput: "Where is it?", runId: shortId })).toBe("Where is it?");
    expect(runTitleOf({ thread: { id: "thread-1", name: "thread-1" }, firstInput: "Where is it?", runId: shortId })).toBe("Where is it?");
    expect(runTitleOf({ thread: null, firstInput: "Where is it?", runId: shortId })).toBe("Where is it?");
  });
  it("falls back to Run and the last 8 characters of the id", () => {
    expect(runTitleOf({ thread: null, firstInput: null, runId: shortId })).toBe("Run 5678abcd".replace("5678abcd", shortId.slice(-8)));
    expect(runTitleOf({ thread: { id: "t", name: "Thread 2" }, firstInput: "", runId: shortId })).toBe(`Run ${shortId.slice(-8)}`);
  });
  it("never uses the reply text", () => {
    const given = { thread: null, firstInput: null, runId: shortId, output: REPLY, reply: REPLY };
    expect(runTitleOf(given)).toBe(`Run ${shortId.slice(-8)}`);
  });
});

describe("useRunRowTitles", () => {
  it("returns a title for every run id, by the same rule", async () => {
    let seen: ReadonlyMap<string, string> = new Map();
    const Probe = () => { seen = useRunRowTitles(RUNS); return null; };
    host = new ActionHost(() => <Probe />);
    await settle();
    expect([...seen.keys()].sort()).toEqual(RUNS.map((r) => r.id).sort());
    for (const run of RUNS) expect(seen.get(run.id)).toBe(EXPECTED[run.id]);
  });
});

