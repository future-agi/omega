// The reviewer's Skip, the Skipped list and the end of the queue. Mounted in the node-only ActionHost over a fake fetch.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), onBack: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));
const TITLES: Record<string, string> = { run_a: "Where is my parcel?", run_b: "Cancel my order", run_c: "Change my address" };
vi.mock("./run-words.js", () => ({
  relativeTime: (iso: string) => `ago(${iso})`,
  firstLine: (input: unknown) => typeof input === "string" ? input : undefined
}));
vi.mock("../runs/run-title.js", () => ({
  runFallbackTitle: (id: string) => `Run ${id.slice(-8)}`,
  useRunRowTitles: (runs: readonly { id: string }[]) => new Map(runs.map((run) => [run.id, TITLES[run.id] ?? "untitled"]))
}));

const PROTOCOL = "studio-annotation-queue/1";
const queue = { id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts: { pending: 3, done: 4 } } as StudioAnnotationQueue;
const listItem = (id: string) => ({ id, workflowId: "wf", traceId: `t-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z", lastCheckpointId: null, threadId: "thread-1", entryId: "support-agent", project: null });
const claimOf = (itemId: string, runId: string) => ({ protocol: PROTOCOL, item: { id: itemId, runId, status: "pending", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null }, run: listItem(runId) });
const A = () => ({ status: 200, body: claimOf("item_a", "run_a") }), B = () => ({ status: 200, body: claimOf("item_b", "run_b") }), C = () => ({ status: 200, body: claimOf("item_c", "run_c") });
const runView = (id: string, input: string) => ({ ...listItem(id), startedAt: "x", endedAt: "y", output: "ok", supersteps: 1, checkpoints: [], steps: [{ nodeId: "reply", kind: "agent", status: "succeeded", superstep: 0, startedAt: "x", endedAt: "y", input, output: "ok" }] });

type Reply = { status: number; body?: unknown };
let calls: { method: string; path: string; search: string }[] = [];
let claims: Reply[] = [];
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const failure = (status: number, code: string): Reply => ({ status, body: { error: { code, message: `fixture ${code}` } } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  calls.push({ method, path: url.pathname, search: url.search });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "POST" && /\/review$/.test(url.pathname)) return json({ status: 200, body: { protocol: PROTOCOL, item: {}, feedback: [] } });
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (method === "GET" && run !== null) return json({ status: 200, body: runView(run[1]!, TITLES[run[1]!] ?? "") });
  return json(failure(404, "not_found"));
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
async function mount() {
  host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={h.onBack} /></Fragment> as ReactElement);
  await host.settle();
}
const settle = async () => { for (let i = 0; i < 3; i++) await host!.settle(); };
const html = () => renderToStaticMarkup(host!.tree);
const claimCalls = () => calls.filter((call) => call.path.endsWith("/next"));
const searches = () => claimCalls().map((call) => call.search);
const start = async () => { await mount(); click(host!, "reviewer-claim"); await settle(); };
const skip = async () => { click(host!, "reviewer-skip"); await settle(); };
const openSkipped = async () => { click(host!, "reviewer-skipped-toggle"); await settle(); };

beforeEach(() => { vi.clearAllMocks(); calls = []; claims = []; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Reviewer skipping", () => {
  it("Skip records the run, claims the next with the skipped id passed over, and shows Skipped (1) during review", async () => {
    claims = [A(), B()];
    await start();
    expect(controls(host!.tree, "reviewer-skipped-toggle")).toHaveLength(0);
    await skip();
    expect(searches()).toEqual(["", "?skip=item_a"]);
    expect(html()).toContain("Cancel my order");
    expect(html()).toContain("Skipped (1)");
    expect(calls.some((call) => call.path.endsWith("/review"))).toBe(false);
  });

  it("every later claim passes all skipped ids, so a skipped run does not come back", async () => {
    claims = [A(), B(), C()];
    await start();
    await skip();
    await skip();
    expect(searches()[2]).toBe("?skip=item_a&skip=item_b");
    expect(html()).toContain("Change my address");
    expect(html()).toContain("Skipped (2)");
  });

  it("the Skipped view lists agent, relative time and the first line of the input, with a Review this one button each", async () => {
    claims = [A(), B()];
    await start();
    await skip();
    await openSkipped();
    expect(controls(host!.tree, "reviewer-skipped-list")).toHaveLength(1);
    const text = html();
    expect(text).toContain("support-agent");
    expect(text).toContain("ago(");
    expect(text).toContain("Where is my parcel?");
    expect(controls(host!.tree, "reviewer-review-skipped")).toHaveLength(1);
    expect(text).toContain("Review this one");
  });

  it("opening Skipped brings the list into view, since it sits below the run's form", async () => {
    const scrollIntoView = vi.fn();
    vi.stubGlobal("document", { activeElement: null, querySelector: (selector: string) => selector === '[data-testid="reviewer-skipped-list"]' ? { scrollIntoView } : null });
    try {
      claims = [A(), B()];
      await start();
      await skip();
      expect(scrollIntoView).not.toHaveBeenCalled();
      await openSkipped();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      await openSkipped();
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("Review this one claims that item, shows its run, and takes it off the skipped list", async () => {
    claims = [A(), B(), A()];
    await start();
    await skip();
    await openSkipped();
    click(host!, "reviewer-review-skipped");
    await settle();
    expect(searches()[2]).toContain("item=item_a");
    expect(html()).toContain("Where is my parcel?");
    expect(html()).not.toContain("Skipped (");
    expect(controls(host!.tree, "reviewer-skipped-toggle")).toHaveLength(0);
  });

  it("when another reviewer holds the skipped run, says so in words and keeps it in the list", async () => {
    claims = [A(), B(), failure(409, "item_claimed")];
    await start();
    await skip();
    await openSkipped();
    click(host!, "reviewer-review-skipped");
    await settle();
    expect(html()).toMatch(/Someone else is reviewing|another reviewer/i);
    expect(html()).toContain("Skipped (1)");
    expect(html()).toContain("Cancel my order");
  });

  it("when the skipped run is no longer waiting, says so and drops it from the list", async () => {
    claims = [A(), B(), failure(404, "item_not_found")];
    await start();
    await skip();
    await openSkipped();
    click(host!, "reviewer-review-skipped");
    await settle();
    expect(html()).toMatch(/not in this queue any more|not available|not waiting/i);
    expect(html()).not.toContain("Skipped (");
  });

  it("after Done, the next claim still passes the remaining skipped ids", async () => {
    claims = [A(), B(), C()];
    await start();
    await skip();
    click(host!, "reviewer-up");
    click(host!, "reviewer-done");
    await settle();
    expect(searches()[2]).toBe("?skip=item_a");
    expect(html()).toContain("Change my address");
    expect(html()).toContain("Reviewed in this session: 1");
    expect(html()).toContain("Skipped (1)");
  });
});

describe("End of the queue", () => {
  it("with skipped runs says so, lists them with Review buttons, and does not say nothing is waiting", async () => {
    claims = [A(), B(), { status: 204 }];
    await start();
    await skip();
    await skip();
    const text = html();
    expect(text).toContain("You have reached the end of the queue. 2 runs were skipped.");
    expect(text).not.toContain("Nothing is waiting for review.");
    expect(controls(host!.tree, "reviewer-review-skipped")).toHaveLength(2);
    expect(text).toContain("Where is my parcel?");
    expect(text).toContain("Cancel my order");
    expect(controls(host!.tree, "reviewer-start-over")).toHaveLength(1);
    expect(text).toContain("Start over with skipped runs");
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(0);
  });

  it("Start over with skipped runs reopens the first skipped run and removes it from the list", async () => {
    claims = [A(), B(), { status: 204 }, A()];
    await start();
    await skip();
    await skip();
    click(host!, "reviewer-start-over");
    await settle();
    expect(searches()[3]).toContain("item=item_a");
    expect(html()).toContain("Where is my parcel?");
    expect(html()).toContain("Skipped (1)");
    expect(controls(host!.tree, "reviewer-done")).toHaveLength(1);
  });

  it("with nothing skipped says nothing is waiting, with the done count", async () => {
    claims = [{ status: 204 }];
    await start();
    expect(html()).toContain("Nothing is waiting for review.");
    expect(html()).toContain("4 done");
    expect(html()).not.toContain("reached the end");
    expect(controls(host!.tree, "reviewer-start-over")).toHaveLength(0);
  });
});

describe("Skipped list placement", () => {
  it("renders after the run's details and never overlays them", async () => {
    claims = [A(), B()];
    host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={h.onBack} /></Fragment> as ReactElement);
    await host.settle();
    click(host, "reviewer-claim"); await settle();
    click(host, "reviewer-skip"); await settle();
    click(host, "reviewer-skipped-toggle");
    const markup = renderToStaticMarkup(host.tree);
    expect(markup.indexOf('data-testid="reviewer-skipped-list"')).toBeGreaterThan(markup.indexOf('data-testid="reviewer-run"'));
    const css = readFileSync(new URL("./reviewer.css", import.meta.url), "utf8");
    const rule = /\.reviewer-skipped\s*\{[^}]*\}/.exec(css)![0];
    expect(rule).not.toMatch(/position:\s*(absolute|fixed|sticky)/);
    expect(rule).toMatch(/max-height/);
  });
});
