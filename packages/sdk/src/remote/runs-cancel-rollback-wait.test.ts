import { expect, it } from "vitest";
import { connect } from "./index.js";

const base = "https://agent.example/team";
const path = `${base}/studio/v1/runs/r%2F1`;
const cancelled = { id: "r/1", status: "cancelled", output: null, extra: { checkpoint: "c1" } };
const joined = { ...cancelled, extra: { checkpoint: "c2" } };
const details = { runId: "r/1" };
const missing = { error: { code: "run_not_found", message: "Run not found.", details } };

function fixture(post: unknown, postStatus: number, get: unknown = missing, getStatus = 404) {
  const calls: Array<[string, string]> = [];
  const runs = connect(base, { token: "test-token", fetch: async (url, init) => {
    const method = init?.method ?? "GET";
    calls.push([method, String(url)]);
    return Response.json(method === "POST" ? post : get, { status: method === "POST" ? postStatus : getStatus });
  } }).runs;
  return { calls, runs };
}

it("returns the complete rollback response without joining the deleted run", async () => {
  const { calls, runs } = fixture(cancelled, 200);
  expect(await runs.cancel("r/1", "rollback", { wait: true })).toEqual(cancelled);
  expect(calls).toEqual([["POST", `${path}/cancel?action=rollback`]]);
});

it("propagates a refused rollback without a second request", async () => {
  const { calls, runs } = fixture(missing, 404);
  await expect(runs.cancel("r/1", "rollback", { wait: true })).rejects.toMatchObject({ status: 404, code: "run_not_found", details });
  expect(calls).toEqual([["POST", `${path}/cancel?action=rollback`]]);
});

it.each([undefined, "interrupt"] as const)("joins once when waiting for interrupt (%s)", async action => {
  const { calls, runs } = fixture(cancelled, 200, joined, 200);
  expect(await runs.cancel("r/1", action, { wait: true })).toEqual(joined);
  expect(calls).toEqual([["POST", `${path}/cancel`], ["GET", `${path}/join`]]);
});
