import { expect, it } from "vitest";
import { connect } from "./index.js";

function fixture(status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const body = status === 200 ? { deleted: [{ threadId: "a", deletedRunIds: ["r"], keptRunIds: [] }], skipped: [{ threadId: "b", code: "thread_busy" }], prunedCount: 1 }
    : { error: { code: "invalid_request", message: "Invalid strategy", details: { field: "strategy" } } };
  const client = connect("https://agent.example", { token: "fixture-token", fetch: async (url, init) => {
    calls.push({ url, init }); return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  } });
  const threads = client.threads as typeof client.threads & { prune(ids: unknown, options?: unknown): Promise<unknown> };
  return { calls, threads, body };
}
it("prune posts ordered ids and default strategy, forwards signal and returns the entire result", async () => {
  const { calls, threads, body } = fixture();
  const signal = new AbortController().signal;
  expect(await threads.prune(["a", "b"], { signal })).toEqual(body);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://agent.example/studio/v1/threads/prune");
  expect(calls[0]!.init).toMatchObject({ method: "POST", signal });
  expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ threadIds: ["a", "b"], strategy: "delete" });
});
it.each([
  [[], undefined], [Array.from({ length: 1001 }, (_, i) => String(i)), undefined],
  [["a", "a"], undefined], [[1], undefined], [[""], undefined], [["\ud800"], undefined], ["a", undefined],
  [["a"], { strategy: "keep_oldest" }], [["a"], { strategy: null }], [["a"], { extra: true }],
  [["a"], null], [["a"], { signal: "bad" }], [["a"], { signal: { [Symbol.toStringTag]: "AbortSignal", aborted: false } }]
])("prune refuses malformed arguments %# before dispatch", async (ids, options) => {
  const { calls, threads } = fixture();
  expect(threads.prune).toBeTypeOf("function");
  await expect(async () => threads.prune(ids, options)).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
it("prune accepts exactly 1000 ids and explicit delete", async () => {
  const { calls, threads } = fixture();
  await threads.prune(Array.from({ length: 1000 }, (_, i) => String(i)), { strategy: "delete" });
  expect(calls).toHaveLength(1);
});
it("prune sends keep_latest", async () => {
  const { calls, threads } = fixture();
  await threads.prune(["a"], { strategy: "keep_latest" });
  expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ threadIds: ["a"], strategy: "keep_latest" });
});
it("prune preserves server errors without retries", async () => {
  const { calls, threads } = fixture(400);
  await expect(threads.prune(["a"])).rejects.toMatchObject({ code: "invalid_request", status: 400, details: { field: "strategy" } });
  expect(calls).toHaveLength(1);
});
