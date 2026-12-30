// The reviewed list: after reviews the queue lists each reviewed run with its verdict and note, and reopens one.
// Done with nothing filled in saves and says so in place. Mounted in the node-only ActionHost over a fake fetch.
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { markupText } from "../testing/markup-text.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), onBack: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const PROTOCOL = "studio-annotation-queue/1";
const queueOf = (extra: Partial<StudioAnnotationQueue> = {}): StudioAnnotationQueue => ({
  id: "queue_1", name: "Support replies", description: null, instructions: "Mark replies that are rude.", feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "alex", counts: { pending: 3, done: 4 }, ...extra
} as StudioAnnotationQueue);
const listItem = (id: string, threadId: string | null = "thread-1") => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z",
  lastCheckpointId: null, threadId, entryId: "support-agent", project: null
});
const claimOf = (itemId: string, runId: string, threadId: string | null = "thread-1") => ({
  protocol: PROTOCOL, item: { id: itemId, runId, status: "pending", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null }, run: listItem(runId, threadId)
});
const runView = (id: string, input: string, output: string) => ({
  ...listItem(id), startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:05.000Z", output, supersteps: 2, checkpoints: [],
  steps: [
    { nodeId: "triage", kind: "agent", status: "succeeded", superstep: 0, startedAt: "x", endedAt: "y", input, output: "routed" },
    { nodeId: "reply", kind: "agent", status: "failed", superstep: 1, startedAt: "x", endedAt: "y", input: "routed", output }
  ]
});

type Reply = { status: number; body?: unknown };
let calls: { method: string; path: string; search: string; body: unknown }[] = [];
let claims: Reply[] = [];
let doneItems: { id: string; runId: string; reviewer?: string; reviewedAt?: string }[] = [];
let feedbackByRun: Record<string, unknown[]> = {};
let views: Record<string, unknown> = {};
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const feedbackOf = (runId: string, key: string, up: boolean | null, comment: string | null) => ({
  protocol: "studio-run-feedback/1", id: `fb_${runId}_${key}`, runId, key, score: up === null ? null : up ? 1 : 0, value: up, comment, correction: null,
  source: "studio", actor: "alex", createdAt: "2026-11-19T11:00:00.000Z"
});
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: url.pathname, search: url.search, body });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "POST" && /\/items\/[^/]+\/review$/.test(url.pathname)) {
    const sent = body as { feedback: Array<{ key: string; value?: boolean; comment?: string }>; note?: string };
    const itemId = /\/items\/([^/]+)\/review$/.exec(url.pathname)![1]!;
    const runId = itemId === "item_a" ? "run_a" : "run_b";
    const written = sent.feedback.map((entry) => feedbackOf(runId, entry.key, entry.value ?? null, entry.comment ?? null));
    feedbackByRun[runId] = written; doneItems = [{ id: itemId, runId }, ...doneItems];
    return json({ status: 200, body: { protocol: PROTOCOL, item: { id: itemId, runId, status: "done", addedAt: "x", reviewedAt: "y", reviewer: "alex" }, feedback: written } });
  }
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_1/items") {
    const items = url.searchParams.get("status") === "done" ? doneItems.map((entry) => ({ ...entry, status: "done", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: "2026-11-19T11:00:00.000Z", reviewer: "alex" })) : [];
    return json({ status: 200, body: { protocol: PROTOCOL, items, nextCursor: null } });
  }
  const fb = /^\/studio\/v1\/runs\/([^/]+)\/feedback$/.exec(url.pathname);
  if (method === "GET" && fb !== null) return json({ status: 200, body: { protocol: "studio-run-feedback/1", feedback: feedbackByRun[fb[1]!] ?? [], nextCursor: null } });
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && run !== null && views[run[1]!] !== undefined) return json({ status: 200, body: views[run[1]!] });
  return json({ status: 404, body: { error: { code: "not_found", message: "Not in this fixture" } } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
async function mount(queue: StudioAnnotationQueue = queueOf()) {
  host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={h.onBack} /></Fragment> as ReactElement);
  await host.settle();
  return host;
}
const settle = async () => { for (let i = 0; i < 4; i++) await host!.settle(); };
const html = () => renderToStaticMarkup(host!.tree);
const listText = () => controls(host!.tree, "reviewer-reviewed-list").map((node) => renderToStaticMarkup(node)).join(" ");

beforeEach(() => {
  vi.clearAllMocks(); calls = []; claims = []; doneItems = []; feedbackByRun = {};
  views = { run_a: runView("run_a", "Where is my parcel?", "It left the depot today."), run_b: runView("run_b", "Cancel my order", "Done, it is cancelled.") };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Queue reviewed list", () => {
  it("lists runs already reviewed in the queue with their verdict and note", async () => {
    doneItems = [{ id: "item_x", runId: "run_x" }];
    feedbackByRun = { run_x: [feedbackOf("run_x", "thumbs", false, "Too curt"), feedbackOf("run_x", "team_note", null, "Check tone")] };
    views.run_x = runView("run_x", "Hi", "Go away");
    await mount();
    await settle();
    expect(controls(host!.tree, "reviewer-reviewed-list")).toHaveLength(1);
    const text = listText();
    expect(text).toMatch(/Thumbs down/i);
    expect(text).toContain("Too curt");
  });

  it("says who reviewed each run, and names a thumb once", async () => {
    doneItems = [{ id: "item_x", runId: "run_x" }];
    feedbackByRun = { run_x: [feedbackOf("run_x", "thumbs", false, null)] };
    await mount();
    await settle();
    const by = controls(host!.tree, "reviewer-reviewed-by").map((line) => markupText(renderToStaticMarkup(line)));
    expect(by).toHaveLength(1);
    expect(by[0]).toMatch(/^By alex · /);
    expect(listText()).not.toMatch(/Thumbs: Thumbs/);
  });

  it("lists a run just reviewed in this session with its verdict and note", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    click(host!, "reviewer-claim"); await settle();
    click(host!, "reviewer-up"); change(host!, "reviewer-note", "Clear and kind");
    click(host!, "reviewer-done"); await settle();
    const text = listText();
    expect(controls(host!.tree, "reviewer-reviewed-list")).toHaveLength(1);
    expect(text).toMatch(/Thumbs up/i);
    expect(text).toContain("Clear and kind");
  });

  it("has one button per reviewed run that reopens that run", async () => {
    doneItems = [{ id: "item_x", runId: "run_x" }, { id: "item_y", runId: "run_y" }];
    feedbackByRun = { run_x: [feedbackOf("run_x", "thumbs", true, null)], run_y: [feedbackOf("run_y", "thumbs", false, "No")] };
    await mount();
    await settle();
    expect(controls(host!.tree, "reviewer-reopen")).toHaveLength(2);
    click(host!, "reviewer-reopen", 1);
    await settle();
    const opened = h.openDrawer.mock.calls.some((call) => call[2] === "run_y");
    const shown = calls.some((call) => call.method === "GET" && call.path === "/studio/v1/runs/run_y") && controls(host!.tree, "reviewer-run").length > 0;
    expect(opened || shown).toBe(true);
  });

  it("Done with no verdict and no note asks for a verdict in place and sends nothing", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    click(host!, "reviewer-claim"); await settle();
    click(host!, "reviewer-done"); await settle();
    expect(calls.filter((call) => call.path.endsWith("/review"))).toHaveLength(0);
    expect(renderToStaticMarkup(controls(host!.tree, "reviewer-problem")[0]!)).toContain("Choose a thumbs up or down, or add a note, before Done. Skip leaves the run waiting.");
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(1);
  });
});
