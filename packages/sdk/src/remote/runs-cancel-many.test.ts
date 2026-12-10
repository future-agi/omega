import { describe, expect, it } from "vitest";
import { connect } from "./index.js";

type CancelMany = (options: unknown) => Promise<unknown>;

function fixture(status = 200, answer: unknown = { cancelled: ["r1"], skipped: ["r2"] }) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const body = status === 200 ? answer : { error: { code: "invalid_request", message: "unknown field", details: { path: "$.extra" } } };
  const client = connect("https://agent.example", { token: "fixture-token", fetch: async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  } });
  const runs = client.runs as typeof client.runs & { cancelMany: CancelMany };
  const sent = (index = 0): unknown => JSON.parse(String(calls[index]!.init!.body));
  return { calls, runs, sent };
}

describe("runs.cancelMany", () => {
  it("posts run ids in order with the default interrupt action and returns the server's answer", async () => {
    const { calls, runs, sent } = fixture();
    const signal = new AbortController().signal;
    expect(runs.cancelMany).toBeTypeOf("function");
    expect(await runs.cancelMany({ runIds: ["r2", "r1"], signal })).toEqual({ cancelled: ["r1"], skipped: ["r2"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://agent.example/studio/v1/runs/cancel");
    expect(calls[0]!.init).toMatchObject({ method: "POST", signal });
    expect(sent()).toEqual({ runIds: ["r2", "r1"], action: "interrupt" });
  });

  it.each(["pending", "running", "all"])("posts a thread selector with status %s", async (status) => {
    const { calls, runs, sent } = fixture();
    await runs.cancelMany({ threadId: "t1", status });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://agent.example/studio/v1/runs/cancel");
    expect(sent()).toEqual({ threadId: "t1", status, action: "interrupt" });
  });

  it.each(["interrupt", "rollback"])("sends action %s for both selectors", async (action) => {
    const { calls, runs, sent } = fixture();
    await runs.cancelMany({ runIds: ["r1"], action });
    await runs.cancelMany({ threadId: "t1", status: "all", action });
    expect(calls).toHaveLength(2);
    expect(sent(0)).toEqual({ runIds: ["r1"], action });
    expect(sent(1)).toEqual({ threadId: "t1", status: "all", action });
  });

  it("accepts exactly 100 distinct run ids", async () => {
    const { calls, runs, sent } = fixture();
    const ids = Array.from({ length: 100 }, (_, index) => `r${index}`);
    await runs.cancelMany({ runIds: ids });
    expect(calls).toHaveLength(1);
    expect(sent()).toEqual({ runIds: ids, action: "interrupt" });
  });

  it("returns the server's lists unchanged", async () => {
    const answer = { cancelled: [], skipped: ["done-1", "done-2"] };
    const { runs } = fixture(200, answer);
    expect(await runs.cancelMany({ threadId: "t1", status: "pending" })).toEqual(answer);
  });

  it.each<[string, unknown]>([
    ["no options", undefined],
    ["null options", null],
    ["an array as options", [["r1"]]],
    ["neither selector", {}],
    ["neither selector with an action", { action: "interrupt" }],
    ["both selectors", { runIds: ["r1"], threadId: "t1", status: "pending" }],
    ["status with run ids", { runIds: ["r1"], status: "pending" }],
    ["a thread without status", { threadId: "t1" }],
    ["a blank thread id", { threadId: "  ", status: "pending" }],
    ["a non-string thread id", { threadId: 7, status: "pending" }],
    ["a malformed thread id", { threadId: "\ud800", status: "pending" }],
    ["an unknown status", { threadId: "t1", status: "queued" }],
    ["a null status", { threadId: "t1", status: null }],
    ["an unknown action", { runIds: ["r1"], action: "stop" }],
    ["a null action", { runIds: ["r1"], action: null }],
    ["no run ids", { runIds: [] }],
    ["101 run ids", { runIds: Array.from({ length: 101 }, (_, index) => `r${index}`) }],
    ["duplicate run ids", { runIds: ["r1", "r1"] }],
    ["a blank run id", { runIds: ["r1", " "] }],
    ["an empty run id", { runIds: [""] }],
    ["a non-string run id", { runIds: [1] }],
    ["a malformed run id", { runIds: ["\udc00"] }],
    ["a sparse run id list", { runIds: [, "r1"] }],
    ["run ids as a string", { runIds: "r1" }],
    ["run ids as a set", { runIds: new Set(["r1"]) }],
    ["an unknown option", { runIds: ["r1"], wait: true }],
    ["a LangGraph-style snake_case option", { run_ids: ["r1"] }],
    ["a look-alike signal", { runIds: ["r1"], signal: { aborted: false } }]
  ])("refuses %s with invalid_request before any request", async (_name, options) => {
    const { calls, runs } = fixture();
    await expect(runs.cancelMany(options)).rejects.toMatchObject({ code: "invalid_request", status: null });
    expect(calls).toHaveLength(0);
  });

  it("reads only own fields: inherited selectors are not used", async () => {
    const { calls, runs } = fixture();
    const inherited = Object.create({ runIds: ["r1"] }) as object;
    await expect(runs.cancelMany(inherited)).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });

  it("reads each option of a Proxy or getter once", async () => {
    const { calls, runs, sent } = fixture();
    const reads: string[] = [];
    let ids = ["r1", "r2"];
    const proxy = new Proxy({ runIds: ids, action: "rollback" }, {
      get(target, key, receiver) {
        reads.push(String(key));
        const value = Reflect.get(target, key, receiver);
        if (key === "runIds") ids = ["changed"];
        return value;
      }
    });
    await runs.cancelMany(proxy);
    expect(reads.filter(key => key === "runIds")).toHaveLength(1);
    expect(reads.filter(key => key === "action")).toHaveLength(1);
    expect(sent()).toEqual({ runIds: ["r1", "r2"], action: "rollback" });
    let statusReads = 0;
    const getter = { threadId: "t1", get status() { statusReads += 1; return statusReads === 1 ? "pending" : "bogus"; } };
    await runs.cancelMany(getter);
    expect(statusReads).toBe(1);
    expect(sent(1)).toEqual({ threadId: "t1", status: "pending", action: "interrupt" });
    expect(calls).toHaveLength(2);
    expect(ids).toEqual(["changed"]);
  });

  it("keeps a server refusal's status, code and details, without retrying", async () => {
    const { calls, runs } = fixture(400);
    await expect(runs.cancelMany({ runIds: ["r1"] })).rejects.toMatchObject({ code: "invalid_request", status: 400, details: { path: "$.extra" } });
    expect(calls).toHaveLength(1);
  });
});
