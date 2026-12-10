// An empty review queue's main button adds runs: it opens the Add runs picker in place, and its hint names controls that exist.
// While reviewing, each run says where it sits in the pass ("Run N of M") and which run it is (its title).
// Node-only ActionHost over a fake fetch.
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

const PROTOCOL = "studio-annotation-queue/1";
const queueOf = (counts: { pending: number; done: number }): StudioAnnotationQueue => ({
  protocol: PROTOCOL, id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts
} as StudioAnnotationQueue);
const listItem = (id: string) => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z",
  lastCheckpointId: null, threadId: null, entryId: "support-agent", project: null
});
const claimOf = (itemId: string, runId: string) => ({
  protocol: PROTOCOL, item: { id: itemId, runId, status: "pending", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null }, run: listItem(runId)
});
const runView = (id: string, input: string) => ({
  ...listItem(id), startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:05.000Z", output: "ok", supersteps: 1, checkpoints: [],
  steps: [{ nodeId: "reply", kind: "agent", status: "succeeded", superstep: 0, startedAt: "x", endedAt: "y", input, output: "ok" }]
});

type Reply = { status: number; body?: unknown };
let calls: { method: string; path: string }[] = [];
let claims: Reply[] = [];
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  calls.push({ method, path: url.pathname });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/items/item_a/review") return json({ status: 200, body: { protocol: PROTOCOL, item: { id: "item_a" } } });
  if (method === "GET" && url.pathname.endsWith("/items")) return json({ status: 200, body: { protocol: PROTOCOL, items: [], nextCursor: null } });
  if (method === "GET" && url.pathname === "/studio/v1/runs") return json({ status: 200, body: { runs: [listItem("run_aaaa1111")], total: 1, nextOffset: null } });
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_aaaa1111") return json({ status: 200, body: runView("run_aaaa1111", "Where is my parcel?") });
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_bbbb2222") return json({ status: 200, body: runView("run_bbbb2222", "Cancel my order") });
  if (method === "GET" && url.pathname.endsWith("/feedback")) return json({ status: 200, body: { feedback: [], nextCursor: null } });
  return json({ status: 404, body: { error: { code: "not_found", message: "Not in this fixture" } } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 5; i++) await host!.settle(); };
const mount = async (counts: { pending: number; done: number }) => {
  host = new ActionHost(() => <Fragment><QueueReviewer queue={queueOf(counts)} onBack={h.onBack} /></Fragment> as ReactElement);
  await settle();
};
const textOf = (id: string) => { const found = controls(host!.tree, id)[0]; return found === undefined ? "" : renderToStaticMarkup(found).replace(/<[^>]+>/g, ""); };

beforeEach(() => { vi.clearAllMocks(); calls = []; claims = []; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("An empty review queue's main button and the run position", () => {
  it("opens the Add runs picker in place from the empty queue's main button, rather than a sheet that does not come up", async () => {
    await mount({ pending: 0, done: 0 });
    expect(controls(host!.tree, "reviewer-pick-run")).toHaveLength(0);
    click(host!, "reviewer-add-runs"); await settle();
    expect(h.openDrawer).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "GET" && call.path === "/studio/v1/runs")).toBe(true);
    expect(controls(host!.tree, "reviewer-pick-run")).toHaveLength(1);
    expect((controls(host!.tree, "reviewer-add-runs-open")[0]?.props as { readonly "aria-expanded"?: boolean } | undefined)?.["aria-expanded"]).toBe(true);
  });

  it("names real controls in the empty queue's hint: the Add runs picker here and Add to review queue… in a run's menu", async () => {
    await mount({ pending: 0, done: 0 });
    const hint = textOf("reviewer-empty-hint");
    expect(hint).not.toContain("Add to review.");
    expect(hint).toContain("Add to review queue…");
    expect(textOf("reviewer-add-runs")).not.toContain("Runs list");
  });

  it("shows Run N of M and the run's title at the top of each run being reviewed", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_aaaa1111") }, { status: 200, body: claimOf("item_b", "run_bbbb2222") }];
    await mount({ pending: 2, done: 0 });
    click(host!, "reviewer-claim"); await settle();
    expect(textOf("reviewer-position")).toBe("Run 1 of 2");
    expect(textOf("reviewer-run-title")).toBe("Where is my parcel?");
    click(host!, "reviewer-up"); click(host!, "reviewer-done"); await settle();
    expect(textOf("reviewer-position")).toBe("Run 2 of 2");
    expect(textOf("reviewer-run-title")).toBe("Cancel my order");
  });

  it("gives each run one number for the pass, so a run reopened from Skipped keeps its own and two runs never share one", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_aaaa1111") }, { status: 200, body: claimOf("item_b", "run_bbbb2222") }, { status: 204 },
      { status: 200, body: claimOf("item_a", "run_aaaa1111") }, { status: 200, body: claimOf("item_b", "run_bbbb2222") }];
    await mount({ pending: 2, done: 0 });
    click(host!, "reviewer-claim"); await settle();
    expect(textOf("reviewer-position")).toBe("Run 1 of 2");
    click(host!, "reviewer-skip"); await settle();
    expect(textOf("reviewer-position")).toBe("Run 2 of 2");
    click(host!, "reviewer-skip"); await settle();
    click(host!, "reviewer-start-over"); await settle();
    expect(textOf("reviewer-run-title")).toBe("Where is my parcel?");
    expect(textOf("reviewer-position")).toBe("Run 1 of 2");
    click(host!, "reviewer-skipped-toggle"); await settle();
    click(host!, "reviewer-review-skipped"); await settle();
    expect(textOf("reviewer-run-title")).toBe("Cancel my order");
    expect(textOf("reviewer-position")).toBe("Run 2 of 2");
  });
});

describe("Focus around the Add runs picker", () => {
  const focused: string[] = [];
  const stubDocument = () => vi.stubGlobal("document", {
    activeElement: null,
    querySelector: (selector: string) => {
      const id = /^\[data-testid="([^"]+)"\]$/.exec(selector)?.[1];
      return id === undefined || controls(host!.tree, id).length === 0 ? null : { focus: () => { focused.push(id); }, scrollIntoView: () => undefined };
    }
  });
  beforeEach(() => { focused.length = 0; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("moves focus into the picker when Choose runs to add opens it, since that button goes away", async () => {
    stubDocument();
    await mount({ pending: 0, done: 0 });
    click(host!, "reviewer-add-runs"); await settle();
    expect(controls(host!.tree, "reviewer-add-runs")).toHaveLength(0);
    expect(focused).toEqual(["reviewer-pick-heading"]);
  });

  it("returns focus to the button that adds runs when the picker closes", async () => {
    stubDocument();
    await mount({ pending: 0, done: 0 });
    click(host!, "reviewer-add-runs"); await settle();
    click(host!, "reviewer-pick-close"); await settle();
    expect(focused).toEqual(["reviewer-pick-heading", "reviewer-add-runs"]);
  });

  it("returns focus to the header's Add runs when the empty queue's button is not there", async () => {
    stubDocument();
    claims = [{ status: 200, body: claimOf("item_a", "run_aaaa1111") }];
    await mount({ pending: 1, done: 0 });
    click(host!, "reviewer-claim"); await settle();
    focused.length = 0;
    click(host!, "reviewer-add-runs-open"); await settle();
    click(host!, "reviewer-pick-close"); await settle();
    expect(focused).toEqual(["reviewer-pick-heading", "reviewer-add-runs-open"]);
  });
});
