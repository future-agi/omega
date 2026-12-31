// The queue reviewer: claim the next run of one queue, read it, leave feedback, save and move on.
// Tests were authored before the view existed. The view is mounted in the node-only ActionHost with a StudioClient over a fake fetch.
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openRecord: vi.fn(), onBack: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openRecordOver: h.openRecord }));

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
let calls: { method: string; path: string; search: string; body: unknown; headers: Headers }[] = [];
let claims: Reply[] = [];
let reviews: Reply[] = [];
let views: Record<string, unknown> = {};
let counts: { pending: number; done: number } | undefined;
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: url.pathname, search: url.search, body, headers: new Headers(init?.headers) });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "POST" && /\/items\/[^/]+\/review$/.test(url.pathname)) return json(reviews.shift() ?? { status: 200, body: { protocol: PROTOCOL, item: {}, feedback: [] } });
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_1" && counts !== undefined)
    return json({ status: 200, body: { protocol: PROTOCOL, queue: queueOf({ counts }) } });
  if (method === "GET" && run !== null && views[run[1]!] !== undefined) return json({ status: 200, body: views[run[1]!] });
  return json({ status: 404, body: { error: { code: "not_found", message: "Not in this fixture" } } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };
const failure = (status: number, code: string): Reply => ({ status, body: { error: { code, message: `fixture ${code}` } } });

let host: ActionHost | undefined;
async function mount(queue: StudioAnnotationQueue = queueOf(), readOnly = false) {
  host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={h.onBack} {...(readOnly ? { readOnly: true } : {})} /></Fragment> as ReactElement);
  await host.settle();
  return host;
}
// A save, the next claim and the run read are three server round trips: give them more than one settle pass.
const settle = async () => { for (let i = 0; i < 3; i++) await host!.settle(); };
const html = () => renderToStaticMarkup(host!.tree);
const claimNext = async () => { click(host!, "reviewer-claim"); await settle(); };
const reviewCalls = () => calls.filter((call) => call.path.endsWith("/review"));
const claimCalls = () => calls.filter((call) => call.path.endsWith("/next"));
const changeAt = (id: string, index: number, value: string) => {
  const control = controls(host!.tree, id)[index];
  if (control?.props.onChange === undefined) throw new Error(`Missing editable ${id}[${index}]`);
  control.props.onChange({ target: { value, checked: false } }); host!.render();
};
type KeyEvent = { key: string; ctrlKey?: boolean; metaKey?: boolean; target?: { tagName: string }; preventDefault: () => void };
// Key events reach the view's root (testid "reviewer"); the target says where focus was.
const press = (key: string, options: { ctrl?: boolean; meta?: boolean; target?: string } = {}) => {
  const root = controls(host!.tree, "reviewer")[0];
  const handler = (root?.props as { onKeyDown?: (event: KeyEvent) => void } | undefined)?.onKeyDown;
  if (handler === undefined) throw new Error("The reviewer root has no key handler");
  handler({ key, ctrlKey: options.ctrl === true, metaKey: options.meta === true, target: { tagName: options.target ?? "BODY" }, preventDefault: () => undefined });
  host!.render();
};
const feedbackSent = () => (reviewCalls().at(-1)!.body as { feedback: Array<Record<string, unknown>>; note?: string });

beforeEach(() => {
  vi.clearAllMocks(); calls = []; claims = []; reviews = []; counts = undefined;
  views = { run_a: runView("run_a", "Where is my parcel?", "It left the depot today."), run_b: runView("run_b", "Cancel my order", "Done, it is cancelled.") };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Queue reviewer", () => {
  it("shows the queue name, its instructions and counts, and claims nothing until asked", async () => {
    await mount();
    const text = html();
    expect(text).toContain("Support replies");
    expect(text).toContain("Mark replies that are rude.");
    expect(controls(host!.tree, "reviewer-counts")[0]).toBeDefined();
    expect(renderToStaticMarkup(controls(host!.tree, "reviewer-counts")[0]!)).toMatch(/3/);
    expect(renderToStaticMarkup(controls(host!.tree, "reviewer-counts")[0]!)).toMatch(/4/);
    expect(text).toContain("Review next run");
    expect(claimCalls()).toHaveLength(0);
  });

  it("shows no counts at all when the server hides them", async () => {
    await mount(queueOf({ counts: null }));
    expect(html()).toContain("Mark replies that are rude.");
    expect(html()).toContain("Reviewed in this session: 0");
    expect(controls(host!.tree, "reviewer-counts")).toHaveLength(0);
  });

  it("Review next run claims the queue's next item", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    await claimNext();
    expect(claimCalls().map((call) => call.path)).toEqual(["/studio/v1/annotation-queues/queue_1/next"]);
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(1);
  });

  it("says nothing is waiting, with the done count, when the claim is empty", async () => {
    claims = [{ status: 204 }];
    await mount();
    await claimNext();
    const text = html();
    expect(text).toContain("Nothing is waiting for review.");
    expect(text).toMatch(/4/);
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(0);
  });

  it("shows the claimed run: agent, status, input, output and each step as plain text", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    await claimNext();
    const text = html();
    expect(text).toContain("support-agent");
    expect(text).toContain("Succeeded");
    expect(text).toContain("Where is my parcel?");
    expect(text).toContain("It left the depot today.");
    expect(text).toContain("triage");
    expect(text).toContain("reply");
    expect(text).toContain("Failed");
    expect(calls.some((call) => call.method === "GET" && call.path === "/studio/v1/runs/run_a")).toBe(true);
  });

  it("Open the full run opens the run record on the run's thread, over the review", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a", "thread-9") }];
    await mount();
    await claimNext();
    click(host!, "reviewer-open-run");
    expect(h.openRecord.mock.calls).toEqual([["run_a", "thread-9"]]);
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(1);
  });

  it("shows no output and takes no rating for a run that has not ended, and shows the answer once it has", async () => {
    const waiting = { ...runView("run_a", "Please refund it.", "x"), status: "waiting", output: { message: "Please refund it." } };
    claims = [{ status: 200, body: { ...claimOf("item_a", "run_a"), run: { ...listItem("run_a"), status: "running" } } }];
    views["run_a"] = waiting;
    await mount();
    await claimNext();
    expect(controls(host!.tree, "reviewer-no-answer").map((line) => line.props.children)).toEqual([
      "No answer yet: it waits for an approval or an answer. There is nothing to rate; skip it, or look again when it has ended."
    ]);
    expect(html()).toContain("<dd>Waiting</dd>");
    expect(html()).not.toContain('id="reviewer-output"');
    for (const id of ["reviewer-up", "reviewer-note", "reviewer-done", "reviewer-hint"]) expect(controls(host!.tree, id), id).toHaveLength(0);
    expect(controls(host!.tree, "reviewer-skip")).toHaveLength(1);
    views["run_a"] = { ...waiting, status: "succeeded", output: "Refunded 89.50 EUR." };
    click(host!, "reviewer-look-again");
    await settle();
    expect(controls(host!.tree, "reviewer-no-answer")).toHaveLength(0);
    expect(html()).toContain("Refunded 89.50 EUR.");
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(1);
    expect(reviewCalls()).toHaveLength(0);
  });

  it("reads the queue's counts again with each run, so what others reviewed is counted", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    counts = { pending: 1, done: 6 };
    await mount();
    expect(html()).toContain("4 of 7 reviewed, 3 waiting");
    await claimNext();
    expect(html()).toContain("6 of 7 reviewed, 1 waiting");
    counts = { pending: 0, done: 7 };
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    expect(html()).toContain("7 of 7 reviewed, 0 waiting");
    expect(html()).toContain("Nothing is waiting for review. 7 done.");
    expect(html()).toContain("Reviewed in this session: 1");
  });

  it("refuses an empty review with a plain message and sends nothing", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    await claimNext();
    click(host!, "reviewer-done");
    await settle();
    expect(html()).toContain("Choose a thumbs up or down, or add a note, before Done. Skip leaves the run waiting.");
    expect(reviewCalls()).toHaveLength(0);
  });

  it("Done saves the review as source studio, then claims the next run and says so", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }];
    await mount();
    await claimNext();
    click(host!, "reviewer-up");
    change(host!, "reviewer-note", "check tone again");
    click(host!, "reviewer-done");
    await settle();
    expect(reviewCalls().map((call) => call.path)).toEqual(["/studio/v1/annotation-queues/queue_1/items/item_a/review"]);
    expect(reviewCalls()[0]!.headers.get("x-omega-studio-source") ?? [...reviewCalls()[0]!.headers.values()].join(",")).toContain("studio");
    expect(feedbackSent().feedback).toEqual([{ key: "thumbs", value: true, score: 1, comment: "check tone again" }]);
    expect(feedbackSent().note).toBe("check tone again");
    expect(claimCalls()).toHaveLength(2);
    const text = html();
    expect(text).toContain("Saved. Next run:");
    expect(text).toContain("Cancel my order");
    expect(text).not.toContain("Where is my parcel?");
  });

  it("a thumbs down sends value false and score 0, and Done with an empty queue says nothing is waiting", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    await mount();
    await claimNext();
    click(host!, "reviewer-down");
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "thumbs", value: false, score: 0 }]);
    expect(html()).toContain("Nothing is waiting for review.");
  });

  it("uses the queue's criteria: thumbs and 1-5 scales each get their own controls and comment", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["helpful", "tone:1-5"] }));
    await claimNext();
    expect(controls(host!.tree, "reviewer-key-comment")).toHaveLength(2);
    expect(controls(host!.tree, "reviewer-key-score")).toHaveLength(0);
    expect(controls(host!.tree, "reviewer-up")).toHaveLength(0);
    expect(controls(host!.tree, "reviewer-key-up")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-key-down")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-step")).toHaveLength(5);
    const text = html();
    expect(text).toContain("Helpful");
    expect(text).toContain("Tone");
    for (const label of ["Poor", "Fair", "OK", "Good", "Excellent"]) expect(text).toContain(label);
    click(host!, "reviewer-key-up", 0);
    changeAt("reviewer-key-comment", 1, "a bit curt");
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "helpful", value: true, score: 1 }, { key: "tone", comment: "a bit curt" }]);
  });

  it("a 1-5 criterion is a labelled group of five radio buttons and writes the label as value and the step as score", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["answer_quality:1-5"] }));
    await claimNext();
    const text = html();
    expect(text).toContain("Answer quality");
    expect(text).toContain("radiogroup");
    expect((text.match(/type="radio"/g) ?? []).length).toBe(5);
    for (const [n, label] of [[1, "Poor"], [2, "Fair"], [3, "OK"], [4, "Good"], [5, "Excellent"]] as const) expect(text).toContain(`${n}`), expect(text).toContain(label);
    const steps = controls(host!.tree, "reviewer-step");
    const pick = steps[3]!.props.onClick ?? (() => steps[3]!.props.onChange!({ target: { value: "4", checked: true } }));
    pick(); host!.render();
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "answer_quality", value: "Good", score: 4 }]);
  });

  it("the old 0 to 1 score dropdown is gone", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["helpful", "tone:1-5"] }));
    await claimNext();
    expect(html()).not.toContain("0.25");
    expect(html()).not.toContain("<select");
  });

  it("keys 1 to 5 pick a step on the first 1-5 criterion, also when other criteria are shown", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }];
    await mount(queueOf({ feedbackKeys: ["tone:1-5"] }));
    await claimNext();
    press("5");
    press("2");
    press("3", { target: "TEXTAREA" });
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "tone", value: "Fair", score: 2 }]);
    host!.unmount();
    calls = []; claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["tone:1-5", "helpful"] }));
    await claimNext();
    press("4");
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "tone", value: "Good", score: 4 }]);
  });

  it("keys 1 and 2 pick thumbs on a lone keyed thumbs criterion", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["helpful"] }));
    await claimNext();
    press("2");
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "helpful", value: false, score: 0 }]);
  });

  it("item_claimed keeps the run in the queue, explains, and offers another run", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }];
    reviews = [failure(409, "item_claimed")];
    await mount();
    await claimNext();
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    expect(html()).toContain("Another reviewer holds this run. It stays in the queue; try the next one.");
    click(host!, "reviewer-another");
    await settle();
    expect(claimCalls()).toHaveLength(2);
    expect(html()).toContain("Cancel my order");
  });

  it("item_reviewed says so and moves on to the next run", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }];
    reviews = [failure(409, "item_reviewed")];
    await mount();
    await claimNext();
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    const text = html();
    expect(text).toContain("Someone already reviewed this run.");
    expect(text).toContain("Cancel my order");
    expect(claimCalls()).toHaveLength(2);
  });

  it("item_not_found says the run is not available any more and moves on", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    reviews = [failure(404, "item_not_found")];
    await mount();
    await claimNext();
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    const text = html();
    expect(text).toContain("This run is not available to you any more.");
    expect(claimCalls()).toHaveLength(2);
  });

  it("a failed save keeps what was typed, says why and stays on the run", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    reviews = [failure(500, "internal_error")];
    await mount();
    await claimNext();
    click(host!, "reviewer-down");
    change(host!, "reviewer-note", "second look");
    click(host!, "reviewer-done");
    await settle();
    const text = html();
    expect(text).toContain("fixture internal_error");
    expect(text).toContain("Where is my parcel?");
    expect(claimCalls()).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-note")[0]!.props.value).toBe("second look");
    expect(text).not.toMatch(/Reviewed in this session: 1/);
    click(host!, "reviewer-done");
    await settle();
    expect(reviewCalls()).toHaveLength(2);
    expect(feedbackSent().feedback).toEqual([{ key: "thumbs", value: false, score: 0, comment: "second look" }]);
  });

  it("Skip claims the next run without reviewing, passes the skipped run over, and does not count it as reviewed", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }];
    await mount();
    await claimNext();
    click(host!, "reviewer-skip");
    await settle();
    expect(reviewCalls()).toHaveLength(0);
    expect(claimCalls()).toHaveLength(2);
    expect(claimCalls()[1]!.search).toBe("?skip=item_a");
    expect(html()).toContain("Cancel my order");
    expect(html()).toContain("Reviewed in this session: 0");
  });

  it("read-only shows the queue but no claim, skip, done or feedback controls", async () => {
    await mount(queueOf(), true);
    expect(html()).toContain("Support replies");
    expect(html()).toContain("Mark replies that are rude.");
    for (const id of ["reviewer-claim", "reviewer-skip", "reviewer-done", "reviewer-up", "reviewer-down", "reviewer-comment"]) expect(controls(host!.tree, id)).toHaveLength(0);
    expect(html()).not.toContain("Review next run");
  });

  it("Ctrl+Enter and Cmd+Enter save and go to the next run", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }, { status: 204 }];
    await mount();
    await claimNext();
    click(host!, "reviewer-up");
    press("Enter", { ctrl: true, target: "TEXTAREA" });
    await settle();
    expect(reviewCalls()).toHaveLength(1);
    expect(html()).toContain("Cancel my order");
    click(host!, "reviewer-down");
    press("Enter", { meta: true, target: "TEXTAREA" });
    await settle();
    expect(reviewCalls()).toHaveLength(2);
    expect(feedbackSent().feedback).toEqual([{ key: "thumbs", value: false, score: 0 }]);
  });

  it("a plain Enter does not save", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    await claimNext();
    click(host!, "reviewer-up");
    press("Enter");
    await settle();
    expect(reviewCalls()).toHaveLength(0);
  });

  it("keys 1 and 2 choose thumbs up and down, but not while typing in a field", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    await claimNext();
    press("2");
    press("1");
    press("2", { target: "TEXTAREA" });
    press("2", { target: "INPUT" });
    click(host!, "reviewer-done");
    await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "thumbs", value: true, score: 1 }]);
  });

  it("counts the runs reviewed in this session, and not the skipped ones", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 200, body: claimOf("item_b", "run_b") }, { status: 204 }];
    await mount();
    expect(html()).toContain("Reviewed in this session: 0");
    await claimNext();
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    expect(html()).toContain("Reviewed in this session: 1");
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    expect(html()).toContain("Reviewed in this session: 2");
  });

  it("Done is held while a save is in flight so a second press sends nothing", async () => {
    const gate = deferred<void>();
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    const slow = new StudioClient({ baseUrl: "http://studio.test", token: "t", fetch: async (input, init) => { if (String(input).endsWith("/review")) await gate.promise; return fakeFetch(input, init); } });
    const original = connection.call;
    connection.call = ((work: (client: StudioClient) => Promise<unknown>) => work(slow)) as typeof connection.call;
    try {
      await mount();
      await claimNext();
      click(host!, "reviewer-up");
      click(host!, "reviewer-done");
      click(host!, "reviewer-done");
      gate.resolve(); await settle();
      expect(reviewCalls()).toHaveLength(1);
    } finally { connection.call = original; }
  });
});

describe("Reading the run and the form (r2 walk)", () => {
  it("shows the one text field of an input object as a labelled field, not as JSON", async () => {
    views.run_c = runView("run_c", { question: "Which lane for a refund?" } as never, "fast");
    claims = [{ status: 200, body: claimOf("item_c", "run_c") }];
    await mount();
    await claimNext();
    const input = renderToStaticMarkup(controls(host!.tree, "reviewer-input")[0]!);
    expect(input).toContain("Which lane for a refund?");
    expect(input).toContain("question");
    expect(input).not.toContain("{");
  });
  it("keeps the whole input as JSON when it has several fields", async () => {
    views.run_c = runView("run_c", { question: "Hi", tone: "calm" } as never, "fast");
    claims = [{ status: 200, body: claimOf("item_c", "run_c") }];
    await mount();
    await claimNext();
    expect(renderToStaticMarkup(controls(host!.tree, "reviewer-input")[0]!)).toContain("tone");
  });
  it("takes the empty-form message away once something is rated or written", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount();
    await claimNext();
    click(host!, "reviewer-done");
    expect(html()).toContain("Choose a thumbs up or down");
    click(host!, "reviewer-up");
    expect(html()).not.toContain("Choose a thumbs up or down");
    click(host!, "reviewer-done"); // saves; clean slate for the second case
    click(host!, "reviewer-down");
    expect(html()).not.toContain("Choose a thumbs up or down");
  });
  it("at the end of the queue with skipped runs offers the skipped runs, not a second way to start", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    await mount();
    await claimNext();
    click(host!, "reviewer-skip");
    await settle();
    expect(controls(host!.tree, "reviewer-end")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-start-over")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-claim")).toHaveLength(0);
  });
  it("tells the run summary a review was saved", async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    const heard = vi.fn();
    const { onReviewSaved, announceReviewSaved } = await import("./review-events.js");
    const stop = onReviewSaved(heard);
    announceReviewSaved();
    stop(); announceReviewSaved();
    vi.unstubAllGlobals();
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe("Reading the run, hotkeys and the team note", () => {
  const chatInput = { message: "Where is my parcel?", history: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello, how can I help?" }], chat: { turn: "chat_turn_9f2c", after: null } };
  const reading = async (input: unknown, output: unknown) => {
    views.run_c = { ...runView("run_c", "x", "y"), output, steps: [{ nodeId: "reply", kind: "agent", status: "succeeded", superstep: 0, startedAt: "x", endedAt: "y", input, output }] };
    claims = [{ status: 200, body: claimOf("item_c", "run_c") }];
    await mount(); await claimNext();
  };

  it("shows a chat turn as messages with a role and text, and no internal ids", async () => {
    await reading(chatInput, { route: "fast" });
    const shown = renderToStaticMarkup(controls(host!.tree, "reviewer-input")[0]!);
    expect(shown).toContain("User"); expect(shown).toContain("Agent");
    expect(shown).toContain("Hello, how can I help?"); expect(shown).toContain("Where is my parcel?");
    expect(shown).not.toContain("chat_turn"); expect(shown).not.toContain("{");
  });
  it("shows other output as labelled fields and keeps the raw JSON behind a Raw disclosure", async () => {
    await reading(chatInput, { route: "fast" });
    const out = renderToStaticMarkup(controls(host!.tree, "reviewer-output")[0]!);
    expect(out).toContain("route"); expect(out).toContain("fast"); expect(out).not.toContain("{");
    const raw = renderToStaticMarkup(controls(host!.tree, "reviewer-raw-output")[0]!);
    expect(raw).toContain("Raw"); expect(raw).toContain('{\n  &quot;route&quot;: &quot;fast&quot;\n}');
  });
  it("shows nested values compactly", async () => {
    await reading({ query: "refund", options: { lane: "fast", tags: ["a", "b"] } }, "ok");
    const shown = renderToStaticMarkup(controls(host!.tree, "reviewer-input")[0]!);
    expect(shown).toContain("query"); expect(shown).toContain("refund");
    expect(shown).toContain("options"); expect(shown).toContain("{&quot;lane&quot;:&quot;fast&quot;,&quot;tags&quot;:[&quot;a&quot;,&quot;b&quot;]}");
  });

  it("y and n pick thumbs on the first thumbs criterion, and 1-5 the first scale, ignored while typing", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["tone:1-5", "helpful"] }));
    await claimNext();
    press("n"); press("y"); press("n", { target: "TEXTAREA" }); press("3");
    click(host!, "reviewer-done"); await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "helpful", value: true, score: 1 }, { key: "tone", value: "OK", score: 3 }].sort((a, b) => a.key === "tone" ? -1 : 1));
  });
  it("shows a visible hint for the keys", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }];
    await mount(queueOf({ feedbackKeys: ["tone:1-5", "helpful"] }));
    await claimNext();
    expect(html()).toContain("Keys: 1-5 score, y/n thumbs, Ctrl+Enter done");
  });

  it("also saves the team note as the run's feedback comment, and a note alone is enough", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a") }, { status: 204 }];
    await mount(); await claimNext();
    change(host!, "reviewer-note", "  needs a second look ");
    click(host!, "reviewer-done"); await settle();
    expect(feedbackSent().feedback).toEqual([{ key: "team_note", comment: "needs a second look" }]);
  });
});

describe("Queue reviewer with nothing waiting", () => {
  it("no runs at all: says how to add some and offers no claim button", async () => {
    await mount(queueOf({ counts: { pending: 0, done: 0 } }));
    expect(controls(host!.tree, "reviewer-claim")).toHaveLength(0);
    expect(controls(host!.tree, "reviewer-empty-hint")).toHaveLength(1);
    expect(html()).toContain("Choose runs to add here, or use Add to review queue…");
  });
  it("all done: no claim button and no hint", async () => {
    await mount(queueOf({ counts: { pending: 0, done: 4 } }));
    expect(controls(host!.tree, "reviewer-claim")).toHaveLength(0);
    expect(controls(host!.tree, "reviewer-empty-hint")).toHaveLength(0);
  });
  it("hidden counts keep the claim button and show no hint", async () => {
    await mount(queueOf({ counts: null }));
    expect(controls(host!.tree, "reviewer-claim")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-empty-hint")).toHaveLength(0);
  });
  it("a claim answered empty with nothing done gives the hint after the empty line", async () => {
    claims = [{ status: 204 }];
    await mount(queueOf({ counts: { pending: 1, done: 0 } }));
    await claimNext();
    expect(controls(host!.tree, "reviewer-empty")).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-empty-hint")).toHaveLength(1);
  });
  it("a claim answered empty with runs done keeps 'Nothing is waiting' and no hint", async () => {
    claims = [{ status: 204 }];
    await mount(queueOf({ counts: { pending: 1, done: 4 } }));
    await claimNext();
    expect(html()).toContain("Nothing is waiting for review. 4 done.");
    expect(controls(host!.tree, "reviewer-empty-hint")).toHaveLength(0);
  });
});
