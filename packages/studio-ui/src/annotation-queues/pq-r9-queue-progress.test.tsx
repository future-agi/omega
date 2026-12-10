// Each queue says how far it is reviewed, from the queue's own counts: on its card in the list and at the top of the reviewer.
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ReviewSheet } from "./ReviewSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = {
  protocol: PROTOCOL, id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts: { pending: 1, done: 2 }
} as unknown as StudioAnnotationQueue;
const claim = {
  protocol: PROTOCOL, item: { id: "item_c", runId: "run_c", status: "pending", addedAt: "x", reviewedAt: null, reviewer: null },
  run: { id: "run_c", workflowId: "wf", traceId: "t", status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z", lastCheckpointId: null, threadId: null, entryId: "support-agent", project: null }
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") return json(200, { protocol: PROTOCOL, items: [queue], nextCursor: null });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(200, claim);
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_1/items") return json(200, { protocol: PROTOCOL, items: [], nextCursor: null });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const settle = async () => { for (let i = 0; i < 6; i++) await host!.settle(); };
const textOf = (id: string) => controls(host!.tree, id).map((node) => renderToStaticMarkup(node)).join(" ").replace(/<[^>]+>/g, "");
afterEach(() => { host?.unmount(); host = undefined; });

describe("A queue's progress", () => {
  it("says N of M reviewed from the queue's counts on the queue card and in the reviewer, and numbers the run within the queue", async () => {
    host = new ActionHost(() => <Fragment><ReviewSheet close={() => undefined} /></Fragment> as ReactElement);
    await settle();
    expect(textOf("queues-row")).toContain("2 of 3 reviewed");
    click(host, "queue-review"); await settle();
    expect(textOf("reviewer-counts")).toContain("2 of 3 reviewed");
    click(host, "reviewer-claim"); await settle();
    expect(textOf("reviewer-position")).toBe("Run 3 of 3");
  });
});
