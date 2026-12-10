// threads.getHistory metadata filter and checkpoint selector over a recording transport: no server, no model.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteHistoryPage } from "./index.js";

const BASE = "https://agent.example/team";
const THREAD_PATH = `${BASE}/studio/v1/threads/t%201`;
const PAGE: RemoteHistoryPage = {
  order: "newest_first",
  items: [{
    runId: "r1", threadId: "t 1", metadata: { source: "loop", step: 1, run_id: "r1", user: "ada" },
    checkpoint: { id: "cp/2", phase: "after_superstep", superstep: 1 }
  }],
  before: null
};

function recorder() {
  const calls: Array<{ url: string; method: string; signal: AbortSignal | null | undefined }> = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, method: init?.method ?? "GET", signal: init?.signal });
    return new Response(JSON.stringify(PAGE), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, threads: connect(BASE, { token: "test-token", fetch }).threads };
}
const getHistory = (threads: ReturnType<typeof recorder>["threads"]) =>
  threads.getHistory as unknown as (threadId: string, options?: unknown, ...rest: unknown[]) => Promise<RemoteHistoryPage>;
async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("threads.getHistory metadata and checkpoint", () => {
  it("sends metadata as one JSON query value and returns item metadata unchanged", async () => {
    const { calls, threads } = recorder();
    const page = await threads.getHistory("t 1", { metadata: { run_id: "r1", step: 0 } });
    expect(page).toEqual(PAGE);
    expect(page.items[0]!.metadata).toEqual({ source: "loop", step: 1, run_id: "r1", user: "ada" });
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", `${THREAD_PATH}/history?metadata=%7B%22run_id%22%3A%22r1%22%2C%22step%22%3A0%7D`]
    ]);
  });

  it("accepts a checkpoint id, a checkpoint_id object and an empty checkpoint_ns", async () => {
    const { calls, threads } = recorder();
    await threads.getHistory("t 1", { checkpoint: "cp/1" });
    await threads.getHistory("t 1", { checkpoint: { checkpoint_id: "cp/1" } });
    await threads.getHistory("t 1", { checkpoint: { checkpoint_ns: "", checkpoint_id: "cp/1" }, limit: 2 });
    expect(calls.map((call) => call.url)).toEqual([
      `${THREAD_PATH}/history?checkpoint=cp%2F1`,
      `${THREAD_PATH}/history?checkpoint=cp%2F1`,
      `${THREAD_PATH}/history?limit=2&checkpoint=cp%2F1`
    ]);
  });

  it("sends limit, before and metadata in one request, in a fixed order", async () => {
    const { calls, threads } = recorder();
    await threads.getHistory("t 1", { metadata: {}, before: "cp 2", limit: 3 });
    expect(calls.map((call) => call.url)).toEqual([`${THREAD_PATH}/history?limit=3&before=cp+2&metadata=%7B%7D`]);
  });

  it("passes the abort signal to the request", async () => {
    const { calls, threads } = recorder();
    const controller = new AbortController();
    await threads.getHistory("t 1", { limit: 1, signal: controller.signal });
    expect(calls[0]!.url).toBe(`${THREAD_PATH}/history?limit=1`);
    expect(calls[0]!.signal).toBe(controller.signal);
  });

  const refused: Array<[string, unknown]> = [
    ["null metadata", { metadata: null }],
    ["array metadata", { metadata: ["marker"] }],
    ["string metadata", { metadata: "{\"marker\":1}" }],
    ["metadata that is not JSON", { metadata: { marker: 1n } }],
    ["a class instance as metadata", { metadata: new Date(0) }],
    ["metadata with an undefined value", { metadata: { run_id: undefined } }],
    ["metadata with NaN", { metadata: { step: Number.NaN } }],
    ["metadata with Infinity", { metadata: { step: Number.POSITIVE_INFINITY } }],
    ["metadata with a function", { metadata: { marker: () => 1 } }],
    ["metadata with a nested Date", { metadata: { at: new Date(0) } }],
    ["metadata with a nested Map", { metadata: { marker: new Map() } }],
    ["metadata with a sparse array", { metadata: { list: [1, , 3] } }],
    ["metadata with a toJSON object", { metadata: { marker: { toJSON: () => "x" } } }],
    ["an empty checkpoint id", { checkpoint: "" }],
    ["a blank checkpoint id", { checkpoint: "  " }],
    ["a checkpoint id with a lone surrogate", { checkpoint: "\uD800" }],
    ["a checkpoint_id with a lone surrogate", { checkpoint: { checkpoint_id: "cp\uDC00" } }],
    ["a numeric checkpoint", { checkpoint: 42 }],
    ["a checkpoint object without checkpoint_id", { checkpoint: {} }],
    ["a checkpoint object with another key", { checkpoint: { checkpoint_id: "marker", junk: {} } }],
    ["a checkpoint object with a checkpoint_map that names something", { checkpoint: { checkpoint_id: "marker", checkpoint_map: { child: "x" } } }],
    ["a checkpoint object of another thread", { checkpoint: { checkpoint_id: "marker", thread_id: "other" } }],
    ["a camelCase checkpoint id", { checkpoint: { checkpointId: "marker" } }],
    ["before together with checkpoint", { before: "cp/1", checkpoint: "marker" }]
  ];
  it.each(refused)("refuses %s before any request", async (_label, options) => {
    const { calls, threads } = recorder();
    const error = await refusal(getHistory(threads)("t 1", options));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(error.message).toMatch(/^threads\.getHistory /);
    expect(error.message).not.toContain("marker");
    expect(calls).toHaveLength(0);
  });

  it("sends nested JSON metadata unchanged", async () => {
    const { calls, threads } = recorder();
    const metadata = { tier: { level: 1, tags: ["a", null, true] }, note: "x" };
    await threads.getHistory("t 1", { metadata });
    expect(new URL(calls[0]!.url).searchParams.get("metadata")).toBe(JSON.stringify(metadata));
  });

  it("leaves undefined metadata and checkpoint out of the query", async () => {
    const { calls, threads } = recorder();
    await threads.getHistory("t 1", { metadata: undefined, checkpoint: undefined, limit: 1 });
    expect(calls.map((call) => call.url)).toEqual([`${THREAD_PATH}/history?limit=1`]);
  });

  it("keeps history itself to limit and before", async () => {
    const { calls, threads } = recorder();
    await threads.history("t 1", { limit: 1, metadata: { a: 1 } } as never);
    expect(calls.map((call) => call.url)).toEqual([`${THREAD_PATH}/history?limit=1`]);
  });
});
