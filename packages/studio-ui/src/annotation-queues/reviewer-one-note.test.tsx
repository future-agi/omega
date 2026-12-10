// The queue reviewer has one note box, Done and Skip stay pinned below it, and what was saved stays visible.
// The view is mounted in the node-only ActionHost with a StudioClient over a fake fetch.
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), onBack: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const PROTOCOL = "studio-annotation-queue/1";
const queueOf = (extra: Partial<StudioAnnotationQueue> = {}): StudioAnnotationQueue => ({
  id: "queue_1", name: "Support replies", description: null, instructions: "Mark replies that are rude.", feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts: { pending: 3, done: 4 }, ...extra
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
let calls: { method: string; path: string; search: string; body: unknown; headers: Headers }[] = [];
let claims: Reply[] = [];
let reviews: Reply[] = [];
let views: Record<string, unknown> = {};
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: url.pathname, search: url.search, body, headers: new Headers(init?.headers) });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "POST" && /\/items\/[^/]+\/review$/.test(url.pathname)) return json(reviews.shift() ?? { status: 200, body: { protocol: PROTOCOL, item: {}, feedback: [] } });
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
const settle = async () => { for (let i = 0; i < 3; i++) await host!.settle(); };
const html = () => renderToStaticMarkup(host!.tree);
const claimNext = async () => { click(host!, "reviewer-claim"); await settle(); };
const reviewCalls = () => calls.filter((call) => call.path.endsWith("/review"));
const sent = () => reviewCalls()[0]!.body as { feedback: { key: string; comment?: string }[]; note?: string };
const textareas = () => html().match(/<textarea/g)?.length ?? 0;

beforeEach(() => {
  calls = []; claims = []; reviews = []; views = { run_a: runView("run_a", "Where is my parcel?", "It ships today"), run_b: runView("run_b", "Cancel my order", "Done") };
  h.onBack.mockClear(); h.openDrawer.mockClear();
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("one note box on the review screen", () => {
  it("shows a single text box in the default form, with no separate Comment and Note for the team boxes", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(); await claimNext();
    expect(textareas()).toBe(1);
    expect(controls(host!.tree, "reviewer-comment")).toHaveLength(0);
    expect(html()).not.toContain("Note for the team");
  });

  it("keeps one general note box next to per-criterion comments when the queue names several criteria", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["tone:1-5", "helpful"] })); await claimNext();
    expect(controls(host!.tree, "reviewer-note")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-comment")).toHaveLength(0);
    expect(textareas()).toBe(3);
    expect(html()).not.toContain("Note for the team");
  });

  it("sends the single box's text as the verdict's comment and the note, with no separate team note entry", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    await mount(); await claimNext();
    click(host!, "reviewer-up");
    change(host!, "reviewer-note", "Clear and polite");
    click(host!, "reviewer-done"); await settle();
    expect(sent().note).toBe("Clear and polite");
    expect(sent().feedback).toEqual([{ key: "thumbs", value: true, score: 1, comment: "Clear and polite" }]);
  });

  it("puts Done and Skip after the note box inside the form", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(); await claimNext();
    const text = html();
    const form = text.slice(text.indexOf('class="reviewer-form"'));
    expect(form).toContain('data-testid="reviewer-note"');
    expect(form.indexOf('data-testid="reviewer-note"')).toBeLessThan(form.indexOf('data-testid="reviewer-done"'));
    expect(form.indexOf('data-testid="reviewer-done"')).toBeLessThan(form.indexOf('data-testid="reviewer-skip"'));
    expect(form.indexOf('data-testid="reviewer-note"')).toBeGreaterThan(-1);
    expect(textareas()).toBe(1);
  });
});

describe("what was saved stays visible after Done", () => {
  it("lists the saved note for the run just reviewed while the next run is open", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }];
    await mount(); await claimNext();
    click(host!, "reviewer-down");
    change(host!, "reviewer-note", "Too curt for a refund question");
    click(host!, "reviewer-done"); await settle();
    const saved = controls(host!.tree, "reviewer-saved-feedback");
    expect(saved).toHaveLength(1);
    const text = html();
    const part = text.slice(text.indexOf('data-testid="reviewer-saved-feedback"'));
    expect(part).toContain("Saved note");
    expect(part).toContain("Too curt for a refund question");
  });

  it("keeps the saved note on screen when the queue is empty after Done", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    await mount(); await claimNext();
    change(host!, "reviewer-note", "Needs a second look");
    click(host!, "reviewer-done"); await settle();
    expect(controls(host!.tree, "reviewer-saved-feedback")).toHaveLength(1);
    expect(html()).toContain("Needs a second look");
  });
});
