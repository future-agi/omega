// Adding runs to a review queue: the inline picker and the sheet for one run. Deterministic component tests over a fake fetch.
// Test ids: aq-select (queue select; value "__new__" is "New queue"), aq-new-name, aq-add (the button), aq-result.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import type { DrawerRegistration } from "../app/registry.js";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { AddToQueue } from "./AddToQueue.js";
import { AddToQueueSheet } from "./AddToQueueSheet.js";

const h = vi.hoisted(() => ({ ready: true, close: vi.fn(), onDone: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: h.ready ? "ready" : "unreachable" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = (id: string, name: string): StudioAnnotationQueue => ({
  protocol: PROTOCOL, id, name, description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "local", counts: { pending: 0, done: 0 }
} as StudioAnnotationQueue);
const support = queue("queue_support", "Support review"), triage = queue("queue_triage", "Triage");
let calls: { method: string; url: URL; body: unknown }[] = [];
let queues: StudioAnnotationQueue[] = [];
let listPages: Record<string, { items: StudioAnnotationQueue[]; nextCursor: string | null }> = {};
let addAnswer: { status: number; body: unknown } = { status: 200, body: {} };
let createAnswer: { status: number; body: unknown } = { status: 201, body: {} };
let listAnswer: { status: number; body: unknown } | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") {
    if (listAnswer !== undefined) return json(listAnswer.status, listAnswer.body);
    return json(200, { protocol: PROTOCOL, ...(listPages[url.searchParams.get("cursor") ?? ""] ?? { items: queues, nextCursor: null }) });
  }
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues") return json(createAnswer.status, createAnswer.body);
  if (method === "POST" && /^\/studio\/v1\/annotation-queues\/[^/]+\/items$/.test(url.pathname)) return json(addAnswer.status, addAnswer.body);
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_titled_bbbb2222") return json(200, {
    id: "run_titled_bbbb2222", workflowId: "wf", traceId: "trace-b", status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z",
    lastCheckpointId: null, threadId: null, entryId: "support-agent", project: null, startedAt: "x", endedAt: "y", output: "ok", supersteps: 1, checkpoints: [],
    steps: [{ nodeId: "reply", kind: "agent", status: "succeeded", superstep: 0, startedAt: "x", endedAt: "y", input: "Cancel my order", output: "ok" }]
  });
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_waits_cccc3333") return json(200, { id: "run_waits_cccc3333", status: "waiting", threadId: null, entryId: "support-agent", steps: [] });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };
const failure = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });

let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
async function mountPicker(runIds: readonly string[] = ["run_aaaa1111"]) {
  host = new ActionHost(() => <AddToQueue runIds={runIds} onDone={h.onDone} />);
  await host.settle();
  return host;
}
const adds = () => calls.filter((call) => call.method === "POST" && call.url.pathname.endsWith("/items"));
const creates = () => calls.filter((call) => call.method === "POST" && call.url.pathname === "/studio/v1/annotation-queues");

beforeEach(() => {
  vi.clearAllMocks(); h.ready = true; calls = []; queues = [support, triage]; listPages = {}; listAnswer = undefined;
  addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 1, skipped: [] } };
  createAnswer = { status: 201, body: { protocol: PROTOCOL, queue: queue("queue_new", "Fresh") } };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("AddToQueue picker", () => {
  it("leaves out the runs that have not ended, says so, and adds the others", async () => {
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 1, skipped: [] } };
    host = new ActionHost(() => <AddToQueue runIds={["run_done", "run_waits"]} unfinished={new Set(["run_waits"])} onDone={h.onDone} />);
    await host.settle();
    expect(controls(host.tree, "aq-left-out").map((line) => line.props.children)).toEqual([
      "1 run has not ended, so it has no answer to review yet. It is left out."
    ]);
    expect(controls(host.tree, "aq-add")[0]!.props.children).toBe("Add 1 run to queue");
    click(host, "aq-add");
    await host.settle();
    expect(adds().map((call) => call.body)).toEqual([{ runIds: ["run_done"] }]);
    expect(h.onDone.mock.calls[0]?.[0]).toBe("Added 1 to Support review. 1 run has not ended, so it has no answer to review yet. It is left out.");
  });

  it("adds nothing when no chosen run has ended", async () => {
    host = new ActionHost(() => <AddToQueue runIds={["run_a", "run_b"]} unfinished={new Set(["run_a", "run_b"])} />);
    await host.settle();
    expect(html()).toContain("2 runs have not ended, so they have no answer to review yet. They are left out.");
    expect(controls(host.tree, "aq-add")[0]!.props.disabled).toBe(true);
    click(host, "aq-add");
    await host.settle();
    expect(adds()).toEqual([]);
  });

  it("says the rule for a queue's name before anything is sent", async () => {
    queues = [];
    await mountPicker();
    change(host!, "aq-new-name", "Refund answers, week 52");
    click(host!, "aq-add");
    await host!.settle();
    expect(html()).toContain("A queue name is 1 to 128 letters, digits, spaces or . _ : -, starting with a letter or digit. Please change the name.");
    expect(creates()).toEqual([]);
    change(host!, "aq-new-name", "Refund answers week 52");
    click(host!, "aq-add");
    await host!.settle();
    expect(creates()).toHaveLength(1);
  });

  it("the sheet for one run reads whether it has ended", async () => {
    host = new ActionHost(() => <AddToQueueSheet close={h.close} runId="run_waits_cccc3333" />);
    await host.settle();
    expect(html()).toContain("1 run has not ended, so it has no answer to review yet. It is left out.");
    expect(controls(host.tree, "aq-add")[0]!.props.disabled).toBe(true);
  });

  it("lists the queues (limit 100) in a select and labels the button with the run count", async () => {
    await mountPicker(["run_aaaa1111"]);
    const reads = calls.filter((call) => call.method === "GET");
    expect(reads).toHaveLength(1);
    expect(reads[0]!.url.searchParams.get("limit")).toBe("100");
    expect(controls(host!.tree, "aq-select")).toHaveLength(1);
    expect(html()).toContain("Support review");
    expect(html()).toContain("Triage");
    expect(html()).toContain("Add 1 run to queue");
  });
  it("uses the plural for several runs", async () => {
    await mountPicker(["run_a", "run_b", "run_c"]);
    expect(html()).toContain("Add 3 runs to queue");
  });
  it("follows the next cursor to later pages", async () => {
    listPages = { "": { items: [support], nextCursor: "c2" }, c2: { items: [triage], nextCursor: null } };
    await mountPicker();
    expect(calls.filter((call) => call.method === "GET").map((call) => call.url.searchParams.get("cursor"))).toEqual([null, "c2"]);
    expect(html()).toContain("Triage");
  });
  it("with no queues says so and offers the name field", async () => {
    queues = [];
    await mountPicker();
    expect(html()).toContain("There are no review queues. Create one:");
    expect(controls(host!.tree, "aq-new-name")).toHaveLength(1);
  });
  it("adds the runs to the chosen queue, says what happened, and calls onDone", async () => {
    await mountPicker(["run_aaaa1111", "run_bbbb2222"]);
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 2, skipped: [] } };
    change(host!, "aq-select", "queue_triage");
    click(host!, "aq-add"); await host!.settle();
    expect(adds().map((call) => call.url.pathname)).toEqual(["/studio/v1/annotation-queues/queue_triage/items"]);
    expect(adds()[0]!.body).toEqual({ runIds: ["run_aaaa1111", "run_bbbb2222"] });
    expect(controls(host!.tree, "aq-result")).toHaveLength(1);
    expect(html()).toMatch(/added/i);
    expect(h.onDone).toHaveBeenCalledTimes(1);
  });
  it("names skipped runs in words and does not call onDone when nothing was added", async () => {
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 0, skipped: [{ runId: "run_aaaa1111", reason: "already_queued" }] } };
    await mountPicker();
    change(host!, "aq-select", "queue_support");
    click(host!, "aq-add"); await host!.settle();
    expect(html()).toMatch(/already/i);
    expect(html()).not.toContain("already_queued");
    expect(h.onDone).not.toHaveBeenCalled();
  });
  it("New queue creates the queue by name, then adds the runs to it", async () => {
    await mountPicker();
    change(host!, "aq-select", "__new__");
    expect(controls(host!.tree, "aq-new-name")).toHaveLength(1);
    change(host!, "aq-new-name", "Fresh");
    click(host!, "aq-add"); await host!.settle();
    expect(creates().map((call) => call.body)).toEqual([{ name: "Fresh" }]);
    expect(adds().map((call) => call.url.pathname)).toEqual(["/studio/v1/annotation-queues/queue_new/items"]);
    expect(h.onDone).toHaveBeenCalledTimes(1);
  });
  it("with no queues, creating from the name field also adds", async () => {
    queues = [];
    await mountPicker();
    change(host!, "aq-new-name", "Fresh");
    click(host!, "aq-add"); await host!.settle();
    expect(creates()).toHaveLength(1);
    expect(adds()).toHaveLength(1);
  });
  it("a taken name is explained in words and nothing is added", async () => {
    createAnswer = failure(409, "queue_exists", "exists");
    await mountPicker();
    change(host!, "aq-select", "__new__");
    change(host!, "aq-new-name", "Triage");
    click(host!, "aq-add"); await host!.settle();
    expect(html()).toContain('role="alert"');
    expect(html()).toMatch(/name/i);
    expect(html()).not.toContain("queue_exists");
    expect(adds()).toHaveLength(0);
    expect(h.onDone).not.toHaveBeenCalled();
  });
  it("a queue that was deleted meanwhile shows an error and not a success", async () => {
    addAnswer = failure(404, "queue_not_found", "gone");
    await mountPicker();
    change(host!, "aq-select", "queue_support");
    click(host!, "aq-add"); await host!.settle();
    expect(html()).toContain('role="alert"');
    expect(html()).not.toContain("queue_not_found");
    expect(h.onDone).not.toHaveBeenCalled();
  });
  it("a failed list (404) shows the error text", async () => {
    listAnswer = failure(404, "not_found", "No such route here");
    await mountPicker();
    expect(html()).toContain('role="alert"');
    expect(html()).toContain("No such route here");
  });
});

describe("Add to review queue sheet", () => {
  it("is a menu item only when a run exists and opens the add-to-queue drawer", () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "add-to-queue");
    expect(item).toBeDefined();
    expect(item!.available(undefined)).toBe(false);
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("add-to-queue");
  });
  it("shows the title and short run id and adds that one run", async () => {
    const registration = STUDIO_DRAWERS.find((item) => item.id === "add-to-queue");
    expect(registration).toBeDefined();
    const Drawer: DrawerRegistration["Drawer"] = AddToQueueSheet;
    host = new ActionHost(() => <Drawer close={h.close} entryId="support-agent" runId="run_stateless_aaaa1111" run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle();
    expect(html()).toContain("Add to review queue");
    expect(html()).toContain("aaaa1111");
    expect(html()).toContain('role="dialog"');
    change(host, "aq-select", "queue_support");
    click(host, "aq-add"); await host.settle();
    expect(adds()[0]!.body).toEqual({ runIds: ["run_stateless_aaaa1111"] });
  });
  it("titles the run by the same rule as the Runs list and the reviewer: its input's first line when it has one", async () => {
    const Drawer: DrawerRegistration["Drawer"] = AddToQueueSheet;
    host = new ActionHost(() => <Drawer close={h.close} entryId="support-agent" runId="run_titled_bbbb2222" run={undefined} threadId={undefined} focus={undefined} />);
    for (let i = 0; i < 5; i++) await host.settle();
    expect(calls.some((call) => call.method === "GET" && call.url.pathname === "/studio/v1/runs/run_titled_bbbb2222")).toBe(true);
    expect(html()).toContain("Cancel my order");
    expect(html()).not.toContain("Run bbbb2222");
  });
});

describe("AddToQueue: runs already in the chosen queue", () => {
  const queued = new Map<string, readonly string[]>([["run_aaaa1111", ["Support review"]]]);
  async function mountWith(runIds: readonly string[], map: ReadonlyMap<string, readonly string[]> | null = queued) {
    host = new ActionHost(() => <AddToQueue runIds={runIds} onDone={h.onDone} {...(map === null ? {} : { queued: map })} />);
    await host.settle();
    return host;
  }
  it("leaves them out of the count and says how many were left out", async () => {
    await mountWith(["run_aaaa1111", "run_bbbb2222"]);
    change(host!, "aq-select", "queue_support");
    expect(html()).toContain("1 already in this queue");
    expect(html()).toContain("Add 1 run to queue");
    click(host!, "aq-add"); await host!.settle();
    expect(adds()).toHaveLength(1);
    expect(adds()[0]!.body).toEqual({ runIds: ["run_bbbb2222"] });
  });
  it("shows nothing about it for a queue that does not hold them", async () => {
    await mountWith(["run_aaaa1111", "run_bbbb2222"]);
    change(host!, "aq-select", "queue_triage");
    expect(html()).not.toContain("already in this queue");
    expect(html()).toContain("Add 2 runs to queue");
  });
  it("turns the button off when none remain, and sends nothing", async () => {
    await mountWith(["run_aaaa1111"]);
    change(host!, "aq-select", "queue_support");
    expect(html()).toContain("1 already in this queue");
    expect(controls(host!.tree, "aq-add")[0]!.props.disabled).toBe(true);
    const button = controls(host!.tree, "aq-add")[0]!;
    button.props.onClick?.(); await host!.settle();
    expect(adds()).toHaveLength(0);
  });
  it("without the map it adds every run as before", async () => {
    await mountWith(["run_aaaa1111", "run_bbbb2222"], null);
    click(host!, "aq-add"); await host!.settle();
    expect(adds()[0]!.body).toEqual({ runIds: ["run_aaaa1111", "run_bbbb2222"] });
    expect(html()).not.toContain("already in this queue");
  });
});

describe("AddToQueue: what the result says", () => {
  const queued = new Map<string, readonly string[]>([["run_aaaa1111", ["Support review"]]]);
  it("names the queue and how many were added", async () => {
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 4, skipped: [] } };
    await mountPicker(["a", "b", "c", "d"]);
    click(host!, "aq-add"); await host!.settle();
    expect(controls(host!.tree, "aq-result")).toHaveLength(1);
    expect(renderToStaticMarkup(controls(host!.tree, "aq-result")[0]!)).toContain("Added 4 to Support review.");
    expect(h.onDone).toHaveBeenCalledWith("Added 4 to Support review.", "queue_support");
  });
  it("says one run was already in the queue, when the page left it out", async () => {
    host = new ActionHost(() => <AddToQueue runIds={["run_aaaa1111", "run_bbbb2222"]} onDone={h.onDone} queued={queued} />);
    await host.settle();
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 1, skipped: [] } };
    click(host, "aq-add"); await host.settle();
    expect(h.onDone).toHaveBeenCalledWith("Added 1 to Support review. 1 was already in it.", "queue_support");
  });
  it("says several were already in the queue, when the server skipped them", async () => {
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 2, skipped: [{ runId: "a", reason: "already_queued" }, { runId: "b", reason: "already_queued" }] } };
    await mountPicker(["a", "b", "c", "d"]);
    click(host!, "aq-add"); await host!.settle();
    expect(h.onDone).toHaveBeenCalledWith("Added 2 to Support review. 2 were already in it.", "queue_support");
  });
  it("counts both kinds of already-queued runs together", async () => {
    host = new ActionHost(() => <AddToQueue runIds={["run_aaaa1111", "b", "c"]} onDone={h.onDone} queued={queued} />);
    await host.settle();
    addAnswer = { status: 200, body: { protocol: PROTOCOL, added: 1, skipped: [{ runId: "b", reason: "already_queued" }] } };
    click(host, "aq-add"); await host.settle();
    expect(h.onDone).toHaveBeenCalledWith("Added 1 to Support review. 2 were already in it.", "queue_support");
  });
});

describe("the queue fields are styled", () => {
  const css = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
  it("the review form's and the picker's controls have a border, surface and radius", () => {
    for (const [file, selector] of [["./review.css", ".review-form .field"], ["./add-to-queue.css", ".add-to-queue .field"], ["./add-to-queue.css", ".add-to-queue .filter"]] as const) {
      const text = css(file);
      const rule = new RegExp(`${selector.replace(/\./g, "\\.")}[^{]*\\{([^}]*)\\}`).exec(text);
      expect(rule, selector).not.toBeNull();
      expect(rule![1]).toMatch(/border:\s*1px solid var\(--border-strong\)/);
      expect(rule![1]).toMatch(/background:\s*var\(--surface\)/);
    }
  });
  it("the queue name rule is in plain words, not a pattern", () => {
    // Both places that make a queue say the one rule of queue-words.ts.
    const source = readFileSync(new URL("./queue-words.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\^\[A-Za-z0-9\]/);
    expect(source).toContain("A queue name is 1 to 128 letters");
    for (const file of ["./ReviewSheet.tsx", "./AddToQueue.tsx"])
      expect(readFileSync(new URL(file, import.meta.url), "utf8")).toContain("queueNameProblem(");
  });
});
