// threads.prune with LangGraph's strategy keep_latest: the client sends the strategy and returns the server's answer,
// `pruned` included. A recording fake fetch answers; no server runs.
import { expect, it } from "vitest";
import { connect } from "./index.js";

const RESULT = {
  deleted: [], skipped: [{ threadId: "b", code: "checkpoint_not_prunable" }], prunedCount: 1,
  pruned: [{ threadId: "a", checkpointId: "cp-3", deletedRunIds: ["r1"], keptRunIds: [], removedCheckpoints: 4, keptCheckpoints: 1 }]
};

function fixture() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = connect("https://agent.example", { token: "fixture-token", fetch: async (url, init) => {
    calls.push({ url, init }); return new Response(JSON.stringify(RESULT), { status: 200, headers: { "content-type": "application/json" } });
  } });
  // The strategy is new; this call type keeps the file compilable against a client that takes delete only.
  const prune = (ids: readonly string[], options: { readonly strategy?: string; readonly signal?: AbortSignal }) =>
    client.threads.prune(ids, options as unknown as Parameters<typeof client.threads.prune>[1]);
  return { calls, prune };
}

it("sends strategy keep_latest and returns the whole answer, pruned included", async () => {
  const { calls, prune } = fixture();
  const signal = new AbortController().signal;
  expect(await prune(["a", "b"], { strategy: "keep_latest", signal })).toEqual(RESULT);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://agent.example/studio/v1/threads/prune");
  expect(calls[0]!.init).toMatchObject({ method: "POST", signal });
  expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({ threadIds: ["a", "b"], strategy: "keep_latest" });
});

it("keeps delete as the default and sends an explicit delete unchanged", async () => {
  const { calls, prune } = fixture();
  await prune(["a"], {});
  await prune(["a"], { strategy: "delete" });
  expect(calls.map((call) => JSON.parse(String(call.init!.body)))).toEqual([
    { threadIds: ["a"], strategy: "delete" }, { threadIds: ["a"], strategy: "delete" }
  ]);
});

it("refuses another strategy before any request", async () => {
  const { calls, prune } = fixture();
  for (const strategy of ["keep_oldest", "KEEP_LATEST", "", "keep latest"]) {
    await expect(prune(["a"], { strategy })).rejects.toMatchObject({ code: "invalid_request", status: null });
  }
  expect(calls).toHaveLength(0);
});
