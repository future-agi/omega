// The ids of getState's interrupts for every kind of pause the interrupts list holds: a bridged LangGraph interrupt() (one, or
// several in parallel), a tool approval, and a wait that comes back (a loop pass, an occurrence). Each id is the row id of
// GET /studio/v1/interrupts, so interrupts.resolve(id) and command.resume keyed by it reach the pause. A fake fetch answers
// with the shapes a real `omega serve` sent (the live proof is examples/interrupt-ids.test.mjs); no server, no model.
import { describe, expect, it } from "vitest";
import { connect } from "./index.js";

const BASE = "https://agent.example/team";
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

function server(waiting: unknown, rows: readonly object[], native?: unknown) {
  const state = { threadId: "t1", runId: "r1", state: { runId: "r1", threadId: "t1", status: "waiting", checkpointId: "cp2", phase: "waiting",
    superstep: 1, values: {}, next: [], completed: [], output: { waiting } }, ...(native === undefined ? {} : { native }) };
  const fetch = async (url: string): Promise<Response> => json(url.includes("/interrupts") ? { interrupts: rows } : state);
  return connect(BASE, { token: "t", fetch }).threads as unknown as { getState(id: string): Promise<{ interrupts: unknown[] }> };
}
const row = (id: string, key: string, kind = "wait") => ({ id, runId: "r1", kind, key, status: "pending" });
const view = (...interrupts: object[]) => ({ values: {}, next: [], interrupts });

describe("interrupt ids beyond a plain wait", () => {
  it("a bridged single interrupt(): the native value, unwrapped, with the row id of langgraph:id:<id>", async () => {
    const threads = server({ kind: "interrupt", value: { question: "ok?" } }, [row("r1:wait:langgraph:id:lg1", "langgraph:id:lg1")],
      view({ value: { question: "ok?" }, id: "lg1" }));
    expect((await threads.getState("t1")).interrupts).toEqual([{ value: { question: "ok?" }, id: "r1:wait:langgraph:id:lg1" }]);
  });

  it("a bridged pair of parallel interrupts: one entry each, in the native order, with their row ids", async () => {
    const waiting = { kind: "interrupt", value: [{ id: "a", value: { question: "first?" } }, { id: "b", value: { question: "second?" } }] };
    const rows = [row("r1:wait:langgraph:id:b", "langgraph:id:b"), row("r1:wait:langgraph:id:a", "langgraph:id:a")];
    const expected = [{ value: { question: "first?" }, id: "r1:wait:langgraph:id:a" }, { value: { question: "second?" }, id: "r1:wait:langgraph:id:b" }];
    const withView = server(waiting, rows, view({ value: { question: "first?" }, id: "a" }, { value: { question: "second?" }, id: "b" }));
    expect((await withView.getState("t1")).interrupts).toEqual(expected);
    // Without the native view the waiting value itself carries the ids.
    expect((await server(waiting, rows).getState("t1")).interrupts).toEqual(expected);
  });

  it("a single bridged interrupt() with no native view still takes the run's one langgraph row", async () => {
    const threads = server({ kind: "interrupt", value: { question: "ok?" } }, [row("r1:wait:langgraph:id:lg1", "langgraph:id:lg1")]);
    expect((await threads.getState("t1")).interrupts).toEqual([{ value: { question: "ok?" }, id: "r1:wait:langgraph:id:lg1" }]);
  });

  it("tool approvals waiting together: each takes the id of the row of its approvalId", async () => {
    const refund = { kind: "approval", nodeId: "refund", approvalId: "refund", reason: "r" }, discount = { kind: "approval", nodeId: "discount", approvalId: "discount", reason: "d" };
    const threads = server([refund, discount], [row("r1:approval:discount", "discount", "approval"), row("r1:approval:refund", "refund", "approval")]);
    expect((await threads.getState("t1")).interrupts).toEqual([{ value: refund, id: "r1:approval:refund" }, { value: discount, id: "r1:approval:discount" }]);
  });

  it("an approval with no row yet keeps the store's base id, run:approval:<approvalId>", async () => {
    const refund = { kind: "approval", approvalId: "refund" };
    expect((await server(refund, []).getState("t1")).interrupts).toEqual([{ value: refund, id: "r1:approval:refund" }]);
  });

  it("a wait that came back: a loop pass key and an occurrence suffix are the row id as listed", async () => {
    const pass = { kind: "wait", resumeKey: "again#pass2" };
    expect((await server(pass, [row("r1:wait:again#pass2", "again#pass2")]).getState("t1")).interrupts).toEqual([{ value: pass, id: "r1:wait:again#pass2" }]);
    const again = { kind: "approval", approvalId: "ok" };
    expect((await server(again, [row("r1:approval:ok#2", "ok", "approval")]).getState("t1")).interrupts).toEqual([{ value: again, id: "r1:approval:ok#2" }]);
  });
});

describe("command.resume keyed by those ids", () => {
  const rows = [{ id: "r1:approval:refund", runId: "r1", kind: "approval", key: "refund", status: "pending" },
    { id: "r1:approval:discount", runId: "r1", kind: "approval", key: "discount", status: "pending" }];
  function recording(pending: readonly object[]) {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const path = url.slice(BASE.length);
      calls.push({ method: init?.method ?? "GET", path, body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
      if (path.startsWith("/studio/v1/interrupts?")) return json({ interrupts: pending });
      if (path.endsWith("/resolve")) return json({ run: { id: "r1", status: "succeeded" }, interrupt: {} });
      return json({ id: "r1", status: "succeeded" });
    };
    return { calls, runs: connect(BASE, { token: "t", fetch }).runs as unknown as { wait(body: unknown, options: unknown): Promise<unknown> } };
  }

  it("answers an approval by its row id with a decision, one at a time or together", async () => {
    const one = recording([rows[0]!]);
    await one.runs.wait({ command: { resume: { "r1:approval:refund": "approve" } } }, { threadId: "t1" });
    expect(one.calls.at(-1)).toEqual({ method: "POST", path: "/studio/v1/interrupts/r1%3Aapproval%3Arefund/resolve", body: { decision: "approve" } });
    const two = recording(rows);
    await two.runs.wait({ command: { resume: { "r1:approval:refund": true, "r1:approval:discount": { decision: "reject", reason: "no" } } } }, { threadId: "t1" });
    expect(two.calls.find((call) => call.path === "/studio/v1/interrupts/resolve")!.body).toEqual({ resolutions: [
      { interruptId: "r1:approval:refund", decision: "approve" }, { interruptId: "r1:approval:discount", decision: "reject", reason: "no" }] });
  });

  it("refuses an approval answer that is not a decision, before any answer is sent", async () => {
    const bad = recording([rows[0]!]);
    await expect(bad.runs.wait({ command: { resume: { "r1:approval:refund": { plan: "pro" } } } }, { threadId: "t1" })).rejects.toMatchObject({ code: "invalid_request" });
    expect(bad.calls.some((call) => call.path.endsWith("/resolve"))).toBe(false);
  });

  it("refuses a null reason like any reason that is not a string, before any answer is sent", async () => {
    for (const reason of [null, 5]) {
      const bad = recording([rows[0]!]);
      await expect(bad.runs.wait({ command: { resume: { "r1:approval:refund": { decision: "reject", reason } } } }, { threadId: "t1" })).rejects.toMatchObject({ code: "invalid_request" });
      expect(bad.calls.some((call) => call.path.endsWith("/resolve"))).toBe(false);
    }
  });
});
