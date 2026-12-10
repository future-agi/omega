// Reopen on a reviewed run shows that run in the reviewer with its saved review filled in; Done saves the change through the run's feedback.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { QueueReviewer } from "./QueueReviewer.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = {
  id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts: { pending: 1, done: 2 }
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
  source: "studio", actor: "nikhil", createdAt: "2026-11-19T11:00:00.000Z"
});

let calls: { method: string; path: string; body: unknown }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  calls.push({ method, path: url.pathname, body });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_1/items") {
    const items = url.searchParams.get("status") === "done" ? [{ id: "item_y", runId: "run_y", status: "done", addedAt: "x", reviewedAt: "y", reviewer: "nikhil" }] : [];
    return json(200, { protocol: PROTOCOL, items, nextCursor: null });
  }
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_y/feedback") return json(200, { protocol: "studio-run-feedback/1", feedback: [{ ...feedbackOf("run_y", "thumbs", false, "Too curt"), mine: true }], nextCursor: null });
  if (method === "POST" && url.pathname === "/studio/v1/runs/run_y/feedback") {
    const sent = body as { key: string; value?: boolean; comment?: string };
    return json(201, { protocol: "studio-run-feedback/1", feedback: { ...feedbackOf("run_y", sent.key, sent.value ?? null, sent.comment ?? null), id: "fb_new" } });
  }
  if (method === "DELETE" && url.pathname.startsWith("/studio/v1/runs/run_y/feedback/")) return json(200, { protocol: "studio-run-feedback/1", id: "fb_run_y_thumbs", runId: "run_y", deleted: true });
  if (method === "GET" && url.pathname === "/studio/v1/runs/run_y") return json(200, runView("run_y", "Go away."));
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 6; i++) await host!.settle(); };
const textOf = (id: string) => controls(host!.tree, id).map((node) => renderToStaticMarkup(node)).join(" ");
const pressed = (id: string) => (controls(host!.tree, id)[0]?.props as { "aria-pressed"?: boolean } | undefined)?.["aria-pressed"];

beforeEach(() => { vi.clearAllMocks(); calls = []; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Reopen on a reviewed run", () => {
  it("shows that run in the reviewer with its saved review filled in, and Done updates the review", async () => {
    host = new ActionHost(() => <Fragment><QueueReviewer queue={queue} onBack={() => undefined} /></Fragment> as ReactElement);
    await settle();
    click(host, "reviewer-reopen"); await settle();
    expect(h.openDrawer).not.toHaveBeenCalled();
    expect(controls(host.tree, "reviewer-run")).toHaveLength(1);
    expect(textOf("reviewer-output")).toContain("Go away.");
    expect(pressed("reviewer-down")).toBe(true);
    expect((controls(host.tree, "reviewer-note")[0]?.props as { value?: string }).value).toBe("Too curt");
    click(host, "reviewer-up"); click(host, "reviewer-done"); await settle();
    expect(calls.some((call) => call.path.endsWith("/review"))).toBe(false);
    const added = calls.filter((call) => call.method === "POST" && call.path === "/studio/v1/runs/run_y/feedback");
    expect(added.map((call) => call.body)).toEqual([{ key: "thumbs", value: true, score: 1, comment: "Too curt" }]);
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/studio/v1/runs/run_y/feedback/fb_run_y_thumbs")).toBe(true);
    expect(controls(host.tree, "reviewer-run")).toHaveLength(0);
  });
});

describe("Reopen on a phone", () => {
  it("keeps the Reopen button whole: the row wraps and the button does not shrink", () => {
    const css = readFileSync(new URL("./reviewer.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    expect(css).toMatch(/\.reviewer-reviewed li \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.reviewer-reviewed li > \.button \{[^}]*flex: none[^}]*white-space: nowrap/);
  });
});
