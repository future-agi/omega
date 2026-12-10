// The reviewer and the Add runs picker name a run's agent as the Runs page and the project page do: the entry's display
// name from the connection's entries list, else its id. Node-only ActionHost over a fake fetch.
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { AddRunsPicker } from "./AddRunsPicker.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = { protocol: PROTOCOL, id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts: { pending: 2, done: 0 } } as StudioAnnotationQueue;
const listItem = (id: string, entryId: string) => ({ id, workflowId: "wf", traceId: `t-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z", lastCheckpointId: null, threadId: "thread-1", entryId, project: null });
const claimOf = (itemId: string, runId: string, entryId: string) => ({ protocol: PROTOCOL, item: { id: itemId, runId, status: "pending", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null }, run: listItem(runId, entryId) });

type Reply = { status: number; body?: unknown };
let claims: Reply[] = [];
let entries: Reply = { status: 200, body: { entries: [] } };
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/entries") return json(entries);
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "GET" && url.pathname === "/studio/v1/runs") return json({ status: 200, body: { runs: [listItem("run_a", "support"), listItem("run_b", "checkout")], total: 2, nextOffset: null } });
  return json({ status: 404, body: { error: { code: "not_found", message: "Not in this fixture" } } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const mountView = async (view: () => ReactElement) => { host = new ActionHost(() => <Fragment>{view()}</Fragment>); await settle(); };
const settle = async () => { for (let i = 0; i < 4; i++) await host!.settle(); };
const texts = (id: string) => controls(host!.tree, id).map((element) => renderToStaticMarkup(element).replace(/<[^>]*>/g, ""));
const agentsOf = (id: string) => texts(id).map((text) => text.split(",")[0]);

beforeEach(() => {
  vi.clearAllMocks(); claims = [];
  entries = { status: 200, body: { entries: [{ id: "support", kind: "graph", label: "Support" }, { id: "checkout", kind: "graph" }] } };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("The reviewer names a run's agent by its display name", () => {
  it("shows the entry's label for the held run and in the Skipped list, and the id when the entry has no label", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_a", "support") }, { status: 200, body: claimOf("item_b", "run_b", "checkout") }];
    await mountView(() => <QueueReviewer queue={queue} onBack={() => undefined} />);
    click(host!, "reviewer-claim"); await settle();
    expect(texts("reviewer-run-agent")).toEqual(["Support"]);
    click(host!, "reviewer-skip"); await settle();
    expect(texts("reviewer-run-agent")).toEqual(["checkout"]);
    click(host!, "reviewer-skipped-toggle"); await settle();
    expect(agentsOf("reviewer-skipped-detail")).toEqual(["Support"]);
  });

  it("falls back to the entry id when the entries list cannot be read", async () => {
    entries = { status: 500, body: { error: { code: "internal", message: "fixture" } } };
    claims = [{ status: 200, body: claimOf("item_a", "run_a", "support") }];
    await mountView(() => <QueueReviewer queue={queue} onBack={() => undefined} />);
    click(host!, "reviewer-claim"); await settle();
    expect(texts("reviewer-run-agent")).toEqual(["support"]);
  });

  it("names each Add runs picker row's agent the same way", async () => {
    await mountView(() => <AddRunsPicker queue={queue} onAdded={() => undefined} onReviewFirst={() => undefined} onClose={() => undefined} />);
    expect(agentsOf("reviewer-pick-detail")).toEqual(["Support", "checkout"]);
  });
});
