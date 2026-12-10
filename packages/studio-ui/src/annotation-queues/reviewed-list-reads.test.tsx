// The reviewed list reads each reviewed run's feedback at most four at a time, as the run titles are read, and a list read that fails
// does not keep showing the rows of the read before it. Mounted in the node-only ActionHost over a fake fetch.
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol/client";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { ReviewedList } from "./ReviewedList.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../interrupts/drawer-events.js", () => ({ openStudioDrawer: () => undefined }));

const PROTOCOL = "studio-annotation-queue/1";
let doneRuns: string[] = [];
let listFails = false;
let holdFeedback = false;
let feedbackInFlight = 0, mostFeedbackInFlight = 0;
const held: Array<() => void> = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_1/items") {
    if (listFails) return json(500, { error: { code: "internal", message: "The list could not be read" } });
    const items = doneRuns.map((runId, index) => ({ id: `item_${index}`, runId, status: "done", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: "2026-11-19T11:00:00.000Z", reviewer: "nikhil" }));
    return json(200, { protocol: PROTOCOL, items, nextCursor: null });
  }
  if (method === "GET" && /^\/studio\/v1\/runs\/[^/]+\/feedback$/.test(url.pathname)) {
    feedbackInFlight += 1; mostFeedbackInFlight = Math.max(mostFeedbackInFlight, feedbackInFlight);
    if (holdFeedback) await new Promise<void>((resolve) => held.push(resolve));
    feedbackInFlight -= 1;
    return json(200, { protocol: "studio-run-feedback/1", feedback: [], nextCursor: null });
  }
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
let refresh = 0;
const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host!.settle(); } };

beforeEach(() => { doneRuns = []; listFails = false; holdFeedback = false; feedbackInFlight = 0; mostFeedbackInFlight = 0; held.length = 0; refresh = 0; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("the reviewed list's reads", () => {
  it("reads at most four runs' feedback at once", async () => {
    doneRuns = Array.from({ length: 10 }, (_, index) => `run_${index}`);
    holdFeedback = true;
    host = new ActionHost(() => <Fragment><ReviewedList queueId="queue_1" refresh={refresh} /></Fragment> as ReactElement);
    await settle();
    while (held.length > 0) { for (const release of held.splice(0)) release(); await settle(); }
    expect(mostFeedbackInFlight).toBeGreaterThan(0);
    expect(mostFeedbackInFlight).toBeLessThanOrEqual(4);
    expect(controls(host.tree, "reviewer-reopen")).toHaveLength(10);
  });

  it("does not keep the old rows when a list read fails", async () => {
    doneRuns = ["run_x"];
    host = new ActionHost(() => <Fragment><ReviewedList queueId="queue_1" refresh={refresh} /></Fragment> as ReactElement);
    await settle();
    expect(controls(host.tree, "reviewer-reopen")).toHaveLength(1);
    listFails = true; refresh += 1; host.render();
    await settle();
    expect(controls(host.tree, "reviewer-reopen")).toHaveLength(0);
  });
});
