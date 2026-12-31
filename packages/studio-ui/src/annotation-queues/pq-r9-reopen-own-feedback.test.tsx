// Reopen fills the form from the reviewer's own newest review in this queue, and Done removes only that reviewer's own entries for this queue's keys.
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = {
  id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "alex", counts: { pending: 1, done: 2 }
} as unknown as StudioAnnotationQueue;
const listItem = (id: string) => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z",
  lastCheckpointId: null, threadId: null, entryId: "support-agent", project: null
});
const runView = (id: string, output: string) => ({
  ...listItem(id), startedAt: "x", endedAt: "y", output, supersteps: 1, checkpoints: [],
  steps: [{ nodeId: "reply", kind: "agent", status: "succeeded", superstep: 0, startedAt: "x", endedAt: "y", input: "Hi", output }]
});
const feedbackOf = (runId: string, key: string, up: boolean | null, comment: string | null) => ({
  protocol: "studio-run-feedback/1", id: `fb_${runId}_${key}`, runId, key, score: up === null ? null : up ? 1 : 0, value: up, comment, correction: null,
  source: "studio", actor: "alex", createdAt: "2026-11-19T11:00:00.000Z"
});
// Newest first, as the server lists them.
const stored = [
  { ...feedbackOf("run_y", "thumbs", true, "Someone else"), id: "fb_other_user", actor: "asha", mine: false, createdAt: "2026-11-19T13:00:00.000Z" },
  { ...feedbackOf("run_y", "thumbs", false, "Newest own"), id: "fb_own_new", mine: true, createdAt: "2026-11-19T12:00:00.000Z" },
  { ...feedbackOf("run_y", "accuracy", true, "From the run page"), id: "fb_own_other_key", mine: true, createdAt: "2026-11-19T11:30:00.000Z" },
  { ...feedbackOf("run_y", "thumbs", true, "Oldest own"), id: "fb_own_old", mine: true, createdAt: "2026-11-19T11:00:00.000Z" }
];

/** The right answer the newest own entry holds. */
let right: unknown = null;
let calls: { method: string; path: string; body: unknown }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  calls.push({ method, path: url.pathname, body });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_1/items") {
    const items = url.searchParams.get("status") === "done" ? [{ id: "item_y", runId: "run_y", status: "done", addedAt: "x", reviewedAt: "y", reviewer: "alex" }] : [];
    return json(200, { protocol: PROTOCOL, items, nextCursor: null });
  }
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_y/feedback") return json(200, { protocol: "studio-run-feedback/1", feedback: stored.map((entry) => entry.id === "fb_own_new" ? { ...entry, correction: right } : entry), nextCursor: null });
  if (method === "POST" && url.pathname === "/studio/v1/runs/run_y/feedback") {
    const sent = body as { key: string; value?: boolean; comment?: string };
    return json(201, { protocol: "studio-run-feedback/1", feedback: { ...feedbackOf("run_y", sent.key, sent.value ?? null, sent.comment ?? null), id: "fb_new", mine: true } });
  }
  if (method === "DELETE" && url.pathname.startsWith("/studio/v1/runs/run_y/feedback/")) {
    const id = url.pathname.split("/").pop()!;
    return json(200, { protocol: "studio-run-feedback/1", id, runId: "run_y", deleted: true });
  }
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_y") return json(200, runView("run_y", "Go away."));
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 6; i++) await host!.settle(); };
const pressed = (id: string) => (controls(host!.tree, id)[0]?.props as { "aria-pressed"?: boolean } | undefined)?.["aria-pressed"];

beforeEach(() => { vi.clearAllMocks(); calls = []; right = null; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Reopen with feedback from others and from elsewhere on the run", () => {
  it("fills the form from the newest own entry and Done deletes only own entries for this queue's keys", async () => {
    host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={() => undefined} /></Fragment> as ReactElement);
    await settle();
    click(host, "reviewer-reopen"); await settle();
    expect(pressed("reviewer-down")).toBe(true);
    expect((controls(host.tree, "reviewer-note")[0]?.props as { value?: string }).value).toBe("Newest own");
    click(host, "reviewer-up"); click(host, "reviewer-done"); await settle();
    const added = calls.filter((call) => call.method === "POST" && call.path === "/studio/v1/runs/run_y/feedback");
    expect(added.map((call) => call.body)).toEqual([{ key: "thumbs", value: true, score: 1, comment: "Newest own" }]);
    const deleted = calls.filter((call) => call.method === "DELETE").map((call) => call.path.split("/").pop()).sort();
    expect(deleted).toEqual(["fb_own_new", "fb_own_old"]);
  });

  it("fills in the right answer the review holds, and saves it again as it was, or as it is typed", async () => {
    right = { total: 12 };
    const saved = () => calls.filter((call) => call.method === "POST").map((call) => (call.body as { correction?: unknown }).correction);
    const reopen = async () => {
      host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={() => undefined} /></Fragment> as ReactElement);
      await settle();
      click(host, "reviewer-reopen"); await settle();
    };
    await reopen();
    expect((controls(host!.tree, "reviewer-correction")[0]!.props as { value: string }).value).toBe('{\n  "total": 12\n}');
    click(host!, "reviewer-done"); await settle();
    expect(saved()).toEqual([{ total: 12 }]);

    host!.unmount(); calls = [];
    await reopen();
    change(host!, "reviewer-correction", " Your parcel leaves today. ");
    click(host!, "reviewer-done"); await settle();
    expect(saved()).toEqual(["Your parcel leaves today."]);
  });
});
