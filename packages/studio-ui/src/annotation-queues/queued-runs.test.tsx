// useQueuedRuns(): which runs already sit in a review queue. Returns { queued: Map<runId, queue names>, failed: boolean, refresh(): void }.
import "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { useQueuedRuns } from "./queued-runs.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = (n: number) => ({ protocol: PROTOCOL, id: `queue_${n}`, name: `Queue ${n}`, description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "local", counts: null });
const entry = (id: string, runId: string, status: "pending" | "done") => ({ id, runId, status, addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null });
let calls: URL[] = [];
let queues: ReturnType<typeof queue>[] = [];
let items: Record<string, Record<string, { items: ReturnType<typeof entry>[]; nextCursor: string | null }>> = {};
let failList = false;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input); calls.push(url);
  if (failList) return json(500, { error: { code: "boom", message: "broke" } });
  if (url.pathname === "/studio/v1/annotation-queues") return json(200, { protocol: PROTOCOL, items: queues, nextCursor: null });
  const found = /^\/studio\/v1\/annotation-queues\/([^/]+)\/items$/.exec(url.pathname);
  if (found !== null) return json(200, { protocol: PROTOCOL, ...(items[found[1]!]?.[url.searchParams.get("cursor") ?? ""] ?? { items: [], nextCursor: null }) });
  return json(404, { error: { code: "not_found", message: "no" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api) };

let host: ActionHost | undefined;
let result: ReturnType<typeof useQueuedRuns>;
async function mount() {
  const Probe = () => { result = useQueuedRuns(); return null; };
  host = new ActionHost(() => <Probe />);
  for (let i = 0; i < 8; i++) await host.settle();
}
const itemReads = () => calls.filter((url) => url.pathname.endsWith("/items"));
beforeEach(() => { calls = []; queues = []; items = {}; failList = false; });
afterEach(() => { host?.unmount(); host = undefined; });

describe("useQueuedRuns", () => {
  it("maps each run to the names of the queues holding it, pending or done", async () => {
    queues = [queue(1), queue(2)];
    items["queue_1"] = { "": { items: [entry("i1", "run_a", "pending"), entry("i2", "run_b", "done")], nextCursor: null } };
    items["queue_2"] = { "": { items: [entry("i3", "run_a", "done")], nextCursor: null } };
    await mount();
    expect(result.failed).toBe(false);
    expect(result.queued.get("run_a")).toEqual(["Queue 1", "Queue 2"]);
    expect(result.queued.get("run_b")).toEqual(["Queue 1"]);
    expect(result.queued.has("run_c")).toBe(false);
  });
  it("lists queues with limit 100 and items with limit 200", async () => {
    queues = [queue(1)];
    await mount();
    expect(calls.find((url) => url.pathname === "/studio/v1/annotation-queues")!.searchParams.get("limit")).toBe("100");
    expect(itemReads()[0]!.searchParams.get("limit")).toBe("200");
  });
  it("follows the item cursor for up to 3 pages", async () => {
    queues = [queue(1)];
    items["queue_1"] = {
      "": { items: [entry("i1", "run_p1", "pending")], nextCursor: "c2" },
      c2: { items: [entry("i2", "run_p2", "pending")], nextCursor: "c3" },
      c3: { items: [entry("i3", "run_p3", "pending")], nextCursor: "c4" },
      c4: { items: [entry("i4", "run_p4", "pending")], nextCursor: null }
    };
    await mount();
    expect(itemReads()).toHaveLength(3);
    expect([...result.queued.keys()].sort()).toEqual(["run_p1", "run_p2", "run_p3"]);
  });
  it("reads the items of at most 10 queues", async () => {
    queues = Array.from({ length: 12 }, (_, i) => queue(i + 1));
    await mount();
    expect(new Set(itemReads().map((url) => url.pathname)).size).toBe(10);
  });
  it("a failed read leaves the map empty and says it could not check", async () => {
    failList = true;
    await mount();
    expect(result.queued.size).toBe(0);
    expect(result.failed).toBe(true);
  });
  it("refresh reads again and picks up new runs", async () => {
    queues = [queue(1)];
    items["queue_1"] = { "": { items: [entry("i1", "run_x", "pending")], nextCursor: null } };
    await mount();
    expect(result.queued.has("run_y")).toBe(false);
    items["queue_1"] = { "": { items: [entry("i1", "run_x", "pending"), entry("i2", "run_y", "pending")], nextCursor: null } };
    result.refresh(); host!.render();
    for (let i = 0; i < 8; i++) await host!.settle();
    expect(result.queued.get("run_y")).toEqual(["Queue 1"]);
  });
});
