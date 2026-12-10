import { describe, expect, it } from "vitest";
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  evaluateJudge,
  parseEvalSuite,
  type EvalJudgeSpec,
  type JsonObject,
  type ModelProvider,
  type RunOutput,
  type ToolCall
} from "./index.js";
import { registerKnownSecretValuesSource } from "./provider-secret-mask.js";
import { judgeToolTrajectory } from "./tool-use-eval.js";

// Use only existing exports so the RED commit exercises the missing judge, not a missing import.
const kind = "tool.trajectory" as EvalJudgeSpec["kind"];
const call = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
function output(calls: ToolCall[]): RunOutput {
  return {
    id: "run_trajectory", agentId: "agent_trajectory", sessionId: "session_trajectory", content: "done",
    messages: calls.map((toolCall) => ({ role: "assistant", content: "", toolCalls: [toolCall] })),
    // Results deliberately do not echo arguments: result content is NOT argument evidence.
    toolResults: calls.map(({ id, name }) => ({ id, name, ok: true, content: { result: "same" } })),
    learningItems: [], memoriesWritten: [], traceId: "trace_trajectory"
  };
}
const score = (calls: JsonObject[], actual: ToolCall[], mode?: string) => evaluateJudge({
  kind, params: { calls, ...(mode === undefined ? {} : { mode }) }
}, output(actual), []);
function suite(params: unknown, level: "suite" | "case" = "suite") {
  const judge = { kind, params };
  return {
    id: "trajectory",
    ...(level === "suite" ? { judges: [judge] } : {}),
    cases: [{ id: "case", input: "go", ...(level === "case" ? { judges: [judge] } : {}) }]
  };
}

// Deterministic fixtures only. No live provider or network calls.
describe("tool.trajectory matching", () => {
  it("EXACT matches names and deeply equal JSON arguments independent of object key order", () => {
    const args = { filter: { active: true, missing: null }, rows: [1, { label: "a" }] };
    const reordered = { rows: [1, { label: "a" }], filter: { missing: null, active: true } };
    const result = score([{ name: "search", args }, { name: "read", args: { id: 2 } }], [
      call("search", reordered), call("read", { id: 2 })
    ], "EXACT");
    expect(result).toMatchObject({ kind, score: 1, passed: true });
    expect(result.metadata).toMatchObject({ mode: "EXACT", expectedCount: 2, actualCount: 2 });
    expect(result.metadata).not.toHaveProperty("unmatchedExpectedIndex");
  });

  it("EXACT rejects reordered calls and reports the first unmatched expected index", () => {
    const result = score([{ name: "search" }, { name: "read" }], [call("read"), call("search")], "EXACT");
    expect(result).toMatchObject({ score: 0, passed: false, metadata: { unmatchedExpectedIndex: 0 } });
    expect(result.reason).toContain("expected call at index 0");
  });

  it("EXACT rejects missing calls with their expected index", () => {
    expect(score([{ name: "search" }, { name: "read" }], [call("search")], "EXACT"))
      .toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 1 } });
  });

  it("EXACT rejects extra actual calls without inventing an unmatched expected call", () => {
    const result = score([{ name: "search" }], [call("search"), call("read")], "EXACT");
    expect(result).toMatchObject({ score: 0, metadata: { unexpectedActualIndex: 1 } });
    expect(result.metadata).not.toHaveProperty("unmatchedExpectedIndex");
  });

  it("EXACT rejects wrong values, extra keys, missing keys, array order and scalar type changes", () => {
    const expected = [{ name: "search", args: { filter: { active: true }, ids: [1, 2], empty: null } }];
    const wrong: JsonObject[] = [
      { filter: { active: false }, ids: [1, 2], empty: null },
      { filter: { active: true }, ids: [1, 2], empty: null, extra: true },
      { filter: { active: true }, ids: [1, 2] },
      { filter: { active: true }, ids: [2, 1], empty: null },
      { filter: { active: true }, ids: ["1", 2], empty: null },
      { filter: { active: true, extra: true }, ids: [1, 2], empty: null }
    ];
    for (const args of wrong) {
      expect(score(expected, [call("search", args)], "EXACT")).toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 0 } });
    }
  });

  it("defaults to EXACT rather than silently accepting a subsequence", () => {
    const expected = [{ name: "search", args: {} }];
    expect(score(expected, [call("search")])).toMatchObject({ score: 1, metadata: { mode: "EXACT" } });
    expect(score(expected, [call("search"), call("read")]).score).toBe(0);
  });

  it("IN_ORDER allows extra calls before, between and after argument-bearing matches", () => {
    const expected = [{ name: "search", args: { q: "a" } }, { name: "read", args: { id: 2 } }];
    expect(score(expected, [call("noise"), call("search", { q: "a" }), call("noise"), call("read", { id: 2 }), call("noise")], "IN_ORDER").score).toBe(1);
    expect(score(expected, [call("read", { id: 2 }), call("search", { q: "a" })], "IN_ORDER"))
      .toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 1 } });
    expect(score(expected, [call("search", { q: "wrong" }), call("read", { id: 2 })], "IN_ORDER").score).toBe(0);
  });

  it("IN_ORDER cannot reuse an actual call for duplicate expectations", () => {
    const expected = [{ name: "search", args: { q: "a" } }, { name: "search", args: { q: "a" } }];
    expect(score(expected, [call("search", { q: "a" })], "IN_ORDER"))
      .toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 1 } });
  });

  it("ANY_ORDER ignores order and extra calls while retaining argument checks", () => {
    const expected = [{ name: "search", args: { q: "a" } }, { name: "read", args: { id: 2 } }];
    expect(score(expected, [call("read", { id: 2 }), call("noise"), call("search", { q: "a" })], "ANY_ORDER").score).toBe(1);
    expect(score(expected, [call("read", { id: 2 }), call("search", { q: "wrong" })], "ANY_ORDER"))
      .toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 0 } });
  });

  it("ANY_ORDER requires two distinct actual calls for two identical expectations", () => {
    const expected = [{ name: "search", args: { q: "a" } }, { name: "search", args: { q: "a" } }];
    const same = call("search", { q: "a" });
    expect(score(expected, [same, call("noise")], "ANY_ORDER"))
      .toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 1 } });
    // Array occurrences, not provider-generated ids or object identity, determine multiplicity.
    expect(score(expected, [same, call("noise"), same], "ANY_ORDER").score).toBe(1);
  });

  it("ANY_ORDER reassigns overlapping wildcard and subset matches instead of using greedy matching", () => {
    const actual = [call("search", { q: "a", page: 1 }), call("search", { q: "b", page: 1 })];
    expect(score([{ name: "search" }, { name: "search", args: { q: "a", page: 1 } }], actual, "ANY_ORDER").score).toBe(1);
    expect(score([
      { name: "search", args: { page: 1 }, argsMatch: "subset" },
      { name: "search", args: { q: "a" }, argsMatch: "subset" }
    ], actual, "ANY_ORDER").score).toBe(1);
  });

  it("omitted args match any arguments but an explicit empty object is exact", () => {
    for (const mode of ["EXACT", "IN_ORDER", "ANY_ORDER"]) {
      expect(score([{ name: "search" }], [call("search", { anything: [null, true, 3] })], mode).score).toBe(1);
      expect(score([{ name: "search", args: {} }], [call("search", { anything: true })], mode).score).toBe(0);
    }
  });

  it("argsMatch subset compares declared keys deeply and ignores only undeclared top-level keys", () => {
    const expected = [{ name: "search", args: { filter: { active: true }, ids: [1, 2] }, argsMatch: "subset" }];
    expect(score(expected, [call("search", { filter: { active: true }, ids: [1, 2], page: 1 })]).score).toBe(1);
    expect(score(expected, [call("search", { filter: { active: true, extra: true }, ids: [1, 2] })]).score).toBe(0);
    expect(score(expected, [call("search", { filter: { active: true }, ids: [2, 1] })]).score).toBe(0);
    expect(score(expected, [call("search", { filter: { active: true } })]).score).toBe(0);
    expect(score([{ name: "search", args: {}, argsMatch: "subset" }], [call("search", { page: 1 })]).score).toBe(1);
  });

  it("handles empty expected and actual trajectories in all three modes", () => {
    for (const mode of ["EXACT", "IN_ORDER", "ANY_ORDER"]) {
      expect(score([], [], mode).score).toBe(1);
      expect(score([{ name: "search" }], [], mode)).toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 0 } });
      expect(score([], [call("search")], mode).score).toBe(mode === "EXACT" ? 0 : 1);
    }
  });

  it("reads assistant call arguments across turns and parallel batches, never result content or non-assistant calls", () => {
    const first = call("search", { q: "a" });
    const second = call("read", { id: 2 });
    const third = call("finish", { ok: true });
    const out = output([first, second, third]);
    const withMessages: RunOutput = { ...out, messages: [
      { role: "user", content: "go", toolCalls: [call("noise")] },
      { role: "assistant", content: "", toolCalls: [first, second] },
      { role: "tool", content: "same", toolCalls: [call("noise")] },
      { role: "assistant", content: "", toolCalls: [third] }
    ] };
    expect(evaluateJudge({ kind, params: { calls: [
      { name: "search", args: { q: "a" } }, { name: "read", args: { id: 2 } }, { name: "finish", args: { ok: true } }
    ] } }, withMessages, []).score).toBe(1);
    expect(evaluateJudge({ kind, params: { calls: [{ name: "search", args: { result: "same" } }] } }, output([first]), []).score).toBe(0);
  });

  it("does not accept a provider argument parse error as an empty argument object", () => {
    const malformed = { ...call("search"), argumentsError: "invalid JSON" };
    expect(score([{ name: "search", args: {} }], [malformed]).score).toBe(0);
  });

  it("reports the unmatched index without exposing expected or actual argument values registered as secrets", () => {
    const held = ["trajectory", "fixture", "held", "value"].join("-");
    const other = ["trajectory", "fixture", "other", "value"].join("-");
    const unregister = registerKnownSecretValuesSource(() => [held, other]);
    try {
      for (const mode of ["EXACT", "IN_ORDER", "ANY_ORDER"]) {
        const result = score([{ name: "search" }, { name: "read", args: { id: held } }], [
          call("search"), call("read", { id: other })
        ], mode);
        expect(result).toMatchObject({ score: 0, metadata: { unmatchedExpectedIndex: 1 } });
        expect(result.reason).toContain("expected call at index 1");
        expect(JSON.stringify(result)).not.toContain(held);
        expect(JSON.stringify(result)).not.toContain(other);
        expect(result.metadata).not.toHaveProperty("expected");
        expect(result.metadata).not.toHaveProperty("actual");
      }
    } finally { unregister(); }
  });

  it("EXACT rejects an actual array whose get trap hides an extra element by forging its length", () => {
    const ids = new Proxy([1, 2], {
      get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
    });
    expect(score([{ name: "read", args: { ids: [1] } }], [call("read", { ids })], "EXACT"))
      .toMatchObject({ score: 0, passed: false, metadata: { unmatchedExpectedIndex: 0 } });
  });

  it("EXACT rejects a nested expected array whose index get trap forges a matching value", () => {
    const ids = new Proxy([2], {
      get(target, key, receiver) { return key === "0" ? 1 : Reflect.get(target, key, receiver); }
    });
    expect(score([{ name: "read", args: { groups: [{ ids }] } }], [call("read", { groups: [{ ids: [1] }] })], "EXACT"))
      .toMatchObject({ score: 0, passed: false, metadata: { unmatchedExpectedIndex: 0 } });
  });

  it("EXACT still accepts equal plain arrays at multiple nesting depths", () => {
    const expected = [{ name: "read", args: { ids: [1], groups: [{ ids: [1, [2, null], []] }] } }];
    const actual = [call("read", { ids: [1], groups: [{ ids: [1, [2, null], []] }] })];
    expect(score(expected, actual, "EXACT")).toMatchObject({ score: 1, passed: true });
  });

  it("does not trust get-trap-only argument values or matching options", () => {
    const forgedArgs = new Proxy({ id: 2 }, { get: () => 1 });
    expect(score([{ name: "read", args: { id: 1 } }], [call("read", forgedArgs)]).score).toBe(0);
    const forgedParams = new Proxy({ calls: [{ name: "read" }] }, {
      get(target, key) { return key === "mode" ? "IN_ORDER" : Reflect.get(target, key); }
    });
    expect(evaluateJudge({ kind, params: forgedParams }, output([call("noise"), call("read")]), []).score).toBe(0);
  });
});

describe("tool.trajectory descriptor-backed containers", () => {
  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s ignores a forged index on the actual-call array", (mode) => {
    const actual = new Proxy([call("read", { id: 2 })], {
      get(target, key, receiver) { return key === "0" ? call("read", { id: 1 }) : Reflect.get(target, key, receiver); }
    });
    expect(judgeToolTrajectory(actual, { mode, calls: [{ name: "read", args: { id: 1 } }] }))
      .toMatchObject({ score: 0, metadata: { actualCount: 1, unmatchedExpectedIndex: 0 } });
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s treats a get-trap-only actual call as absent", (mode) => {
    const actual = new Proxy(new Array<ToolCall>(1), {
      get(target, key, receiver) { return key === "0" ? call("read") : Reflect.get(target, key, receiver); }
    });
    expect(judgeToolTrajectory(actual, { mode, calls: [{ name: "read" }] }))
      .toMatchObject({ score: 0, metadata: { actualCount: 1, unmatchedExpectedIndex: 0 } });
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s uses the descriptor length of the actual-call array", (mode) => {
    const actual = new Proxy([call("read")], {
      get(target, key, receiver) { return key === "length" ? 0 : Reflect.get(target, key, receiver); }
    });
    expect(judgeToolTrajectory(actual, { mode, calls: [{ name: "read" }] }))
      .toMatchObject({ score: 1, metadata: { actualCount: 1 } });
  });

  it("EXACT cannot hide an extra actual call with a length get trap", () => {
    const actual = new Proxy([call("read"), call("extra")], {
      get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
    });
    expect(judgeToolTrajectory(actual, { calls: [{ name: "read" }] }))
      .toMatchObject({ score: 0, metadata: { actualCount: 2, unexpectedActualIndex: 1 } });
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s ignores a forged index on the messages array", (mode) => {
    const out = output([call("read", { id: 2 })]);
    const messages = new Proxy(out.messages, {
      get(target, key, receiver) {
        return key === "0" ? { role: "assistant", content: "", toolCalls: [call("read", { id: 1 })] }
          : Reflect.get(target, key, receiver);
      }
    });
    expect(evaluateJudge({ kind, params: { mode, calls: [{ name: "read", args: { id: 1 } }] } }, { ...out, messages }, []))
      .toMatchObject({ score: 0, metadata: { actualCount: 1, unmatchedExpectedIndex: 0 } });
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s ignores a forged index on a message toolCalls array", (mode) => {
    const toolCalls = new Proxy([call("read", { id: 2 })], {
      get(target, key, receiver) { return key === "0" ? call("read", { id: 1 }) : Reflect.get(target, key, receiver); }
    });
    const out: RunOutput = { ...output([]), messages: [{ role: "assistant", content: "", toolCalls }] };
    expect(evaluateJudge({ kind, params: { mode, calls: [{ name: "read", args: { id: 1 } }] } }, out, []))
      .toMatchObject({ score: 0, metadata: { actualCount: 1, unmatchedExpectedIndex: 0 } });
  });

  it.each(["messages", "toolCalls"])("EXACT cannot hide an extra call with a %s length get trap", (container) => {
    const calls = [call("read"), call("extra")];
    const out = output(calls);
    const messages = container === "messages"
      ? new Proxy(out.messages, {
        get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
      })
      : [{ role: "assistant" as const, content: "", toolCalls: new Proxy(calls, {
        get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
      }) }];
    expect(evaluateJudge({ kind, params: { calls: [{ name: "read" }] } }, { ...out, messages }, []))
      .toMatchObject({ score: 0, metadata: { actualCount: 2, unexpectedActualIndex: 1 } });
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s ignores a forged index on params.calls", (mode) => {
    const calls = new Proxy([{ name: "read", args: { id: 2 } }], {
      get(target, key, receiver) { return key === "0" ? { name: "read", args: { id: 1 } } : Reflect.get(target, key, receiver); }
    });
    expect(score(calls, [call("read", { id: 1 })], mode))
      .toMatchObject({ score: 0, metadata: { expectedCount: 1, unmatchedExpectedIndex: 0 } });
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s retains required expectations hidden by a params.calls length get trap", (mode) => {
    const calls = new Proxy([{ name: "read" }, { name: "finish" }], {
      get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
    });
    expect(score(calls, [call("read")], mode))
      .toMatchObject({ score: 0, metadata: { expectedCount: 2, unmatchedExpectedIndex: 1 } });
  });

  it("rejects a get-trap-only expected call during parsing and direct scoring", () => {
    const calls = new Proxy(new Array<JsonObject>(1), {
      get(target, key, receiver) { return key === "0" ? { name: "read" } : Reflect.get(target, key, receiver); }
    });
    expect(() => parseEvalSuite(suite({ calls }))).toThrow("$.judges[0].params.calls[0]");
    expect(() => score(calls, [call("read")])).toThrow("tool.trajectory params.calls[0]");
  });

  it("validates an invalid expected call hidden by a params.calls length get trap", () => {
    const calls = new Proxy([{ name: "read" }, { name: "" }], {
      get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
    });
    expect(() => parseEvalSuite(suite({ calls }))).toThrow("$.judges[0].params.calls[1].name");
    expect(() => score(calls, [call("read")])).toThrow("tool.trajectory params.calls[1].name");
  });

  it("validates nested argument arrays without consulting their get traps or iterators", () => {
    const ids = new Proxy([1, 2], { get() { throw new Error("unexpected argument-array get"); } });
    const params = { calls: [{ name: "read", args: { nested: [{ ids }] } }] };
    const value = suite(params);
    expect(parseEvalSuite(value)).toBe(value);
    expect(score(params.calls, [call("read", { nested: [{ ids: [1, 2] }] })]).score).toBe(1);
  });

  it("validates every descriptor-backed nested argument element despite a forged length", () => {
    const ids = new Proxy([1, Number.NaN], {
      get(target, key, receiver) { return key === "length" ? 1 : Reflect.get(target, key, receiver); }
    });
    const calls = [{ name: "read", args: { ids } }];
    expect(() => parseEvalSuite(suite({ calls }))).toThrow("$.judges[0].params.calls[0].args");
    expect(() => score(calls, [call("read", { ids: [1, 2] })])).toThrow("tool.trajectory params.calls[0].args");
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s never reads output content or toolResults through get traps", (mode) => {
    const reads = { content: 0, toolResults: 0 };
    const out = new Proxy(output([call("read")]), {
      get(target, key, receiver) {
        if (key === "content" || key === "toolResults") reads[key] += 1;
        return Reflect.get(target, key, receiver);
      }
    });
    expect(evaluateJudge({ kind, params: { mode, calls: [{ name: "read" }] } }, out, []))
      .toMatchObject({ score: 1, passed: true, metadata: { mode, actualCount: 1, expectedCount: 1 } });
    expect(reads).toEqual({ content: 0, toolResults: 0 });
  });

  it("does not read irrelevant content or tool-result arrays for trajectory scoring", () => {
    const out = output([call("read")]);
    const content = new Proxy([], { get() { throw new Error("unexpected content-array get"); } });
    const toolResults = new Proxy(out.toolResults, { get() { throw new Error("unexpected result-array get"); } });
    const spec: EvalJudgeSpec = { kind, params: { calls: [{ name: "read" }] } };
    expect(evaluateJudge(spec, { ...out, content }, []).score).toBe(1);
    expect(evaluateJudge(spec, { ...out, toolResults }, []).score).toBe(1);
  });

  it.each(["EXACT", "IN_ORDER", "ANY_ORDER"])("%s preserves matching plain actual and expected arrays", (mode) => {
    const calls: JsonObject[] = [{ name: "read", args: { ids: [1, 2] } }, { name: "finish" }];
    const actual = [call("read", { ids: [1, 2] }), call("finish")];
    expect(judgeToolTrajectory(actual, { mode, calls }))
      .toMatchObject({ score: 1, metadata: { actualCount: 2, expectedCount: 2 } });
    expect(score(calls, actual, mode)).toMatchObject({ score: 1, passed: true });
  });
});

describe("tool.trajectory validation", () => {
  it("accepts all documented modes at suite and case level", () => {
    for (const level of ["suite", "case"] as const) {
      for (const mode of ["EXACT", "IN_ORDER", "ANY_ORDER"]) {
        const value = suite({ mode, calls: [{ name: "search", args: { q: "a" }, argsMatch: "subset" }] }, level);
        expect(parseEvalSuite(value)).toBe(value);
      }
    }
  });

  it("rejects unknown or mis-cased modes with their path at parse time and direct scoring", () => {
    for (const mode of ["exact", "unordered", "PREFIX", 1, null]) {
      const params = { calls: [{ name: "search" }], mode };
      expect(() => parseEvalSuite(suite(params))).toThrow("$.judges[0].params.mode");
      expect(() => parseEvalSuite(suite(params, "case"))).toThrow("$.cases[0].judges[0].params.mode");
      expect(() => evaluateJudge({ kind, params }, output([]), [])).toThrow(/EXACT, IN_ORDER, ANY_ORDER/);
    }
  });

  it("rejects non-object args instead of silently treating them as wildcard arguments", () => {
    for (const args of [null, [], "value", 1, true]) {
      const params = { calls: [{ name: "search", args }] };
      expect(() => parseEvalSuite(suite(params))).toThrow("$.judges[0].params.calls[0].args");
      expect(() => evaluateJudge({ kind, params }, output([]), [])).toThrow(/calls\[0\]\.args/);
    }
  });

  it("requires params, a calls array, nonempty call names and a supported argsMatch", () => {
    const bad: Array<[unknown, string]> = [
      [undefined, ".params"], [null, ".params"], [[], ".params"],
      [{}, ".calls"], [{ calls: {} }, ".calls"], [{ calls: [null] }, ".calls[0]"],
      [{ calls: [{}] }, ".calls[0].name"], [{ calls: [{ name: " " }] }, ".calls[0].name"],
      [{ calls: [{ name: "search", argsMatch: "SUBSET" }] }, ".calls[0].argsMatch"]
    ];
    for (const [params, path] of bad) expect(() => parseEvalSuite(suite(params))).toThrow(`$.judges[0].params${path === ".params" ? "" : path}`);
  });
});

describe("tool.trajectory runner and compatibility", () => {
  it("scores real scripted runtime calls and uses existing per-case and suite averaging", async () => {
    const provider: ModelProvider = {
      id: "trajectory-scripted", supports: ["text"],
      async generate(request) {
        if (request.messages.some((message) => message.role === "tool")) return { content: "done" };
        const user = request.messages.find((message) => message.role === "user");
        return { content: "lookup", toolCalls: [call("account.lookup", { id: user?.content === "correct" ? "acct_1" : "acct_2" })] };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), trace: new InMemoryTraceSink(),
      tools: new ToolRegistry().register(defineTool({
        name: "account.lookup", description: "Lookup fixture account.",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        execute() { return { found: true }; }
      }))
    });
    const result = await new EvalRunner({ runtime, agent: {
      id: "trajectory-agent", name: "Trajectory", instructions: "Lookup then answer.",
      model: provider.id, tools: ["account.lookup"], sandbox: { mode: "none" }
    } }).runSuite(parseEvalSuite({
      id: "trajectory-runtime", judges: [{ kind, params: { mode: "EXACT", calls: [{ name: "account.lookup", args: { id: "acct_1" } }] } }],
      cases: [{ id: "correct", input: "correct" }, { id: "incorrect", input: "incorrect" }]
    }));
    expect(result.caseResults.map((item) => item.judgeResults[0]?.score)).toEqual([1, 0]);
    expect(result.caseResults.map((item) => item.score)).toEqual([1, 0]);
    expect(result).toMatchObject({ passed: false, score: 0.5, passedCases: 1, failedCases: 1 });
  });

  it("CONTROL preserves the byte-identical name-only judge baseline for all existing modes", () => {
    const out = output([call("alpha", { ignored: 1 }), call("beta", { ignored: 2 })]);
    for (const [mode, passed] of [["exact", false], ["prefix", true], ["subsequence", true]] as const) {
      const result = evaluateJudge({ kind: "tool.sequence", params: { names: ["alpha"], mode } }, out, []);
      const baseline = { id: "tool.sequence", kind: "tool.sequence", passed, score: passed ? 1 : 0, weight: 1, required: true,
        reason: passed ? `Tool sequence matched in ${mode} mode.` : `Tool sequence did not match in ${mode} mode.`,
        metadata: { expected: ["alpha"], actual: ["alpha", "beta"], mode } };
      expect(JSON.stringify(result)).toBe(JSON.stringify(baseline));
    }
  });
});
