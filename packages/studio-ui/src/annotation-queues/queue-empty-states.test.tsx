// Empty states of the review queues: an empty queue and an empty queue list each say what they are and offer the next action.
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { QueueReviewer } from "./QueueReviewer.js";
import { ReviewSheet } from "./ReviewSheet.js";

const h = vi.hoisted(() => ({ close: vi.fn(), onBack: vi.fn(), view: "reviewer" as "reviewer" | "sheet" }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const PROTOCOL = "studio-annotation-queue/1";
const queueOf = (counts: { pending: number; done: number } | null): StudioAnnotationQueue => ({
  id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts
} as StudioAnnotationQueue);

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") return json(200, { protocol: PROTOCOL, items: [], nextCursor: null });
  if (method === "GET" && url.pathname.endsWith("/items")) return json(200, { protocol: PROTOCOL, items: [], nextCursor: null });
  if (method === "POST" && url.pathname.endsWith("/next")) return new Response(null, { status: 204 });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 3; i++) await host!.settle(); };
const html = () => renderToStaticMarkup(host!.tree);
async function mountReviewer(counts: { pending: number; done: number } | null) {
  host = new ActionHost(() => <Fragment><QueueReviewer queue={queueOf(counts)} onBack={h.onBack} /></Fragment> as ReactElement);
  await settle();
}
async function mountSheet() {
  host = new ActionHost(() => <ReviewSheet close={h.close} />);
  await settle();
}
beforeEach(() => { vi.clearAllMocks(); });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Queue empty states", () => {
  it("an empty queue says it holds no runs and offers a button that chooses runs to add", async () => {
    await mountReviewer({ pending: 0, done: 0 });
    const text = html();
    expect(text).toMatch(/This queue has no runs/);
    const action = controls(host!.tree, "reviewer-add-runs")[0];
    expect(action).toBeDefined();
    expect(renderToStaticMarkup(action!)).toContain("Choose runs to add");
    expect(() => click(host!, "reviewer-add-runs")).not.toThrow();
  });

  it("an empty queue does not offer Review next run", async () => {
    await mountReviewer({ pending: 0, done: 0 });
    expect(controls(host!.tree, "reviewer-claim")).toHaveLength(0);
  });

  it("the queue list with no queues says so and offers New queue", async () => {
    await mountSheet();
    const text = html();
    expect(text).toMatch(/No review queues/);
    expect(controls(host!.tree, "queues-new")).toHaveLength(1);
    expect(renderToStaticMarkup(controls(host!.tree, "queues-new")[0]!)).toContain("New queue");
    click(host!, "queues-new");
    expect(controls(host!.tree, "queue-name")).toHaveLength(1);
  });
});
