// Run control from the remote client (omega.run-control/v1): a cancel reason, runs.pause, runs.control, and the record
// the server adds under `control`. A recording fetch pins each request and passes the answer through.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteRunControlRecord, type RemoteRunControlled, type RemoteRunsCancelled } from "./index.js";

const BASE = "https://agent.example";
const ACTOR = { kind: "user", display: "Nikhil", id: "user_1" } as const;

function control(action: "cancel" | "pause" | "resume", from: string, to: string, reason?: string): RemoteRunControlRecord {
  return {
    schema: "omega.run-control/v1", scope: "run", target: "r1", action, actor: ACTOR, ...(reason === undefined ? {} : { reason }),
    at: "2026-11-29T00:00:00.000Z", result: { status: "applied", affected: [{ runId: "r1", from, to }] }
  };
}

function fixture(answer: unknown, status = 200) {
  const calls: Array<{ url: string; method: string; body: unknown; signal: AbortSignal | null | undefined }> = [];
  const client = connect(BASE, { token: "fixture-token", fetch: async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, signal: init?.signal });
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  } });
  return { calls, runs: client.runs };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("runs.cancel with a reason", () => {
  it("sends the reason as the JSON body and passes the control record through", async () => {
    const answer = { id: "r1", status: "cancelled", control: control("cancel", "running", "cancelled", "wrong prompt") };
    const { calls, runs } = fixture(answer);
    const run = await runs.cancel("r1", "interrupt", { reason: "wrong prompt" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/studio/v1/runs/r1/cancel`, method: "POST", body: { reason: "wrong prompt" } });
    expect(run.control).toEqual(answer.control);
  });

  it("keeps the empty body without a reason", async () => {
    const { calls, runs } = fixture({ id: "r1", status: "cancelled" });
    await runs.cancel("r1");
    expect(calls[0]!.body).toEqual({});
  });

  it.each([
    [42, "reason is a string"],
    ["x".repeat(281), "at most 280 characters"],
    ["two\nlines", "printable text on one line"]
  ])("refuses the reason %j before any request", async (reason, message) => {
    const { calls, runs } = fixture({});
    const error = await refusal(runs.cancel("r1", "interrupt", { reason: reason as string }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(message);
    expect(calls).toHaveLength(0);
  });
});

describe("runs.pause", () => {
  it("posts to the run's pause route with the reason and answers the run with its control record", async () => {
    const answer = { id: "r1", status: "paused", control: control("pause", "running", "paused", "hold") };
    const { calls, runs } = fixture(answer);
    const signal = new AbortController().signal;
    const run: RemoteRunControlled = await runs.pause("r 1", { reason: "hold", signal });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/studio/v1/runs/r%201/pause`, method: "POST", body: { reason: "hold" } });
    expect(run.control?.result.status).toBe("applied");
    expect(run).toEqual(answer);
  });

  it("sends {} without options and refuses an unknown option", async () => {
    const { calls, runs } = fixture({ id: "r1", status: "queued" }, 202);
    await runs.pause("r1");
    expect(calls[0]!.body).toEqual({});
    const error = await refusal(runs.pause("r1", { actor: "me" } as never));
    expect(error.code).toBe("invalid_request");
    expect(calls).toHaveLength(1);
  });
});

describe("runs.control", () => {
  it.each([
    ["cancel", "/cancel"],
    ["pause", "/pause"],
    ["resume", "/resume"]
  ] as const)("sends %s to the run's %s route with the reason", async (action, route) => {
    const answer = { id: "r1", status: "running", control: control(action, "paused", "running", "go") };
    const { calls, runs } = fixture(answer);
    const run = await runs.control("r1", { action, reason: "go" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `${BASE}/studio/v1/runs/r1${route}`, method: "POST", body: { reason: "go" } });
    expect(run.control).toEqual(answer.control);
  });

  it("a resume without a reason posts {} (a run control body, not a decision)", async () => {
    const { calls, runs } = fixture({ id: "r1", status: "running" });
    await runs.control("r1", { action: "resume" });
    expect(calls[0]).toMatchObject({ url: `${BASE}/studio/v1/runs/r1/resume`, body: {} });
  });

  it("passes a noop record through", async () => {
    const noop = { ...control("cancel", "cancelled", "cancelled"), result: { status: "noop" } };
    const { runs } = fixture({ id: "r1", status: "cancelled", control: noop });
    expect((await runs.control("r1", { action: "cancel" })).control?.result.status).toBe("noop");
  });

  it.each([
    [{ action: "stop" }, "action is cancel, pause or resume"],
    [{ action: "pause", by: "me" }, "only action, reason and signal"],
    [undefined, "action is cancel, pause or resume"]
  ])("refuses %j before any request", async (request, message) => {
    const { calls, runs } = fixture({});
    const error = await refusal(runs.control("r1", request as never));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(message);
    expect(calls).toHaveLength(0);
  });

  it("reads only own option fields", async () => {
    const { calls, runs } = fixture({ id: "r1", status: "paused" });
    const request = Object.assign(Object.create({ reason: "inherited" }) as object, { action: "pause" });
    await runs.control("r1", request as never);
    expect(calls[0]!.body).toEqual({});
  });
});

describe("runs.cancelMany with a reason", () => {
  it("adds the reason to the body and passes the control record through", async () => {
    const record = { ...control("cancel", "running", "cancelled", "cleanup"), target: "t1", scope: "thread" as const };
    const { calls, runs } = fixture({ cancelled: ["r1"], skipped: [], control: record });
    const answer: RemoteRunsCancelled = await runs.cancelMany({ threadId: "t1", status: "all", reason: "cleanup" });
    expect(calls[0]!.body).toEqual({ threadId: "t1", status: "all", action: "interrupt", reason: "cleanup" });
    expect(answer.control).toEqual(record);
  });
});
