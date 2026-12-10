// Toolcall adapter proof: the grader is exhaustively unit-tested (it decides pass/fail), then the
// adapter is exercised end-to-end WITHOUT a model — stubs are invoked directly, simulating exactly
// what the runtime would do (including the injected `callId`), and the recorded sequence is graded.

import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import type { AgentTaskResult } from "../../../agent/contract.js";
import { createToolcallAdapter } from "./adapter.js";
import { BUNDLED_TOOLCALL_TASKS, loadToolcallTasks, type ToolcallExpectedCall } from "./dataset.js";
import { canonicalEqual, matchArguments, matchCallSequence, type CallRecord } from "./match.js";

// ---------------------------------------------------------------------------------------------------
// Grader (match.ts) — the authoritative pass/fail logic.
// ---------------------------------------------------------------------------------------------------

describe("canonicalEqual", () => {
  it("normalizes numbers (1 vs 1.0 vs -0)", () => {
    expect(canonicalEqual(1, 1.0)).toBe(true);
    expect(canonicalEqual(0, -0)).toBe(true);
    expect(canonicalEqual(1, 2)).toBe(false);
  });

  it("compares objects independent of key order", () => {
    expect(canonicalEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(canonicalEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it("compares arrays position-sensitively and handles null", () => {
    expect(canonicalEqual([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(canonicalEqual([1, 2, 3], [3, 2, 1])).toBe(false);
    expect(canonicalEqual(null, null)).toBe(true);
    expect(canonicalEqual(null, {})).toBe(false);
  });
});

describe("matchArguments", () => {
  it("exact: value must equal and extra actual keys are allowed", () => {
    expect(matchArguments({ city: "Paris" }, { city: "Paris" })).toBe(true);
    expect(matchArguments({ city: "Paris", units: "metric" }, { city: "Paris" })).toBe(true);
    expect(matchArguments({ city: "London" }, { city: "Paris" })).toBe(false);
  });

  it("exact: a missing expected key fails", () => {
    expect(matchArguments({ other: 1 }, { city: "Paris" })).toBe(false);
  });

  it("subset: recursively contains objects; primitives must equal", () => {
    expect(matchArguments({ filter: { region: "eu", tier: "gold" } }, { filter: { region: "eu" } }, { filter: "subset" })).toBe(true);
    expect(matchArguments({ filter: { region: "us" } }, { filter: { region: "eu" } }, { filter: "subset" })).toBe(false);
    expect(matchArguments({ n: 5 }, { n: 5 }, { n: "subset" })).toBe(true);
  });

  it("any: key must merely be present, value ignored", () => {
    expect(matchArguments({ query: "whatever" }, { query: "IGNORED" }, { query: "any" })).toBe(true);
    expect(matchArguments({ other: 1 }, { query: "IGNORED" }, { query: "any" })).toBe(false);
  });
});

describe("matchCallSequence", () => {
  const rec = (name: string, args: Record<string, unknown>): CallRecord => ({ name, arguments: args });
  const exp = (name: string, args: Record<string, unknown>, argMatch?: ToolcallExpectedCall["argMatch"]): ToolcallExpectedCall =>
    argMatch === undefined ? { name, arguments: args } : { name, arguments: args, argMatch };

  it("ordered exact: passes on an exact match", () => {
    const r = matchCallSequence([rec("a", { x: 1 }), rec("b", { y: 2 })], [exp("a", { x: 1 }), exp("b", { y: 2 })], {
      toolNames: ["a", "b"]
    });
    expect(r.pass).toBe(true);
    expect(r.mismatches).toHaveLength(0);
  });

  it("ordered exact: fails on wrong argument value", () => {
    const r = matchCallSequence([rec("a", { x: 9 })], [exp("a", { x: 1 })], { toolNames: ["a"] });
    expect(r.pass).toBe(false);
    expect(r.mismatches.join(" ")).toContain("does not match expected");
  });

  it("ordered exact: fails when an extra call is present (extras forbidden)", () => {
    const r = matchCallSequence([rec("a", { x: 1 }), rec("b", {})], [exp("a", { x: 1 })], { toolNames: ["a", "b"] });
    expect(r.pass).toBe(false);
    expect(r.mismatches.join(" ")).toContain("expected exactly 1 call");
  });

  it("ordered + allowExtraCalls: matches expected as an in-order subsequence", () => {
    const r = matchCallSequence(
      [rec("log", {}), rec("a", { x: 1 }), rec("log", {}), rec("b", { y: 2 })],
      [exp("a", { x: 1 }), exp("b", { y: 2 })],
      { allowExtraCalls: true, toolNames: ["a", "b", "log"] }
    );
    expect(r.pass).toBe(true);
  });

  it("ordered + allowExtraCalls: fails when order is violated", () => {
    const r = matchCallSequence([rec("b", { y: 2 }), rec("a", { x: 1 })], [exp("a", { x: 1 }), exp("b", { y: 2 })], {
      allowExtraCalls: true,
      toolNames: ["a", "b"]
    });
    expect(r.pass).toBe(false);
  });

  it("unordered: passes on a reordered multiset match", () => {
    const r = matchCallSequence([rec("g", { city: "Delhi" }), rec("g", { city: "Tokyo" })], [
      exp("g", { city: "Tokyo" }),
      exp("g", { city: "Delhi" })
    ], { orderMatters: false, toolNames: ["g"] });
    expect(r.pass).toBe(true);
  });

  it("unordered: fails on a missing expected call and on an extra call", () => {
    const missing = matchCallSequence([rec("g", { city: "Tokyo" })], [exp("g", { city: "Tokyo" }), exp("g", { city: "Delhi" })], {
      orderMatters: false,
      toolNames: ["g"]
    });
    expect(missing.pass).toBe(false);
    const extra = matchCallSequence([rec("g", { city: "Tokyo" }), rec("g", { city: "Oslo" })], [exp("g", { city: "Tokyo" })], {
      orderMatters: false,
      toolNames: ["g"]
    });
    expect(extra.pass).toBe(false);
    expect(extra.mismatches.join(" ")).toContain("unexpected extra call");
  });

  it("unordered + allowExtraCalls: tolerates extras", () => {
    const r = matchCallSequence([rec("g", { city: "Tokyo" }), rec("g", { city: "Oslo" })], [exp("g", { city: "Tokyo" })], {
      orderMatters: false,
      allowExtraCalls: true,
      toolNames: ["g"]
    });
    expect(r.pass).toBe(true);
  });

  it("flags a hallucinated tool regardless of policy", () => {
    const r = matchCallSequence([rec("made_up", {})], [], { allowExtraCalls: true, toolNames: ["real_tool"] });
    expect(r.pass).toBe(false);
    expect(r.mismatches.join(" ")).toContain("hallucinated tool");
  });

  it("normalizes numbers inside argument comparison", () => {
    const r = matchCallSequence([rec("convert", { amount: 100.0 })], [exp("convert", { amount: 100 })], {
      toolNames: ["convert"]
    });
    expect(r.pass).toBe(true);
  });

  it("empty expected + no recorded calls passes (the no-tool sequence)", () => {
    const r = matchCallSequence([], [], { toolNames: ["decoy"] });
    expect(r.pass).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------
// Adapter — driven WITHOUT a model: stubs are invoked directly, then the recorder is graded.
// ---------------------------------------------------------------------------------------------------

/** Simulate the runtime calling a tool: single-arg execute + an injected callId (which must be stripped). */
async function invoke(tool: ToolDefinition, args: Record<string, unknown>): Promise<JsonValue> {
  const exec = tool.execute as unknown as (input: JsonObject) => JsonValue | Promise<JsonValue>;
  return exec({ ...args, callId: `call_${Math.random().toString(36).slice(2)}` } as JsonObject);
}

function fakeCompletedResult(overrides: Partial<AgentTaskResult> = {}): AgentTaskResult {
  return {
    taskId: "t",
    status: "completed",
    output: "some answer",
    turns: 1,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: 1,
    endedAtMs: 2,
    ...overrides
  };
}

function ctx(): { runId: string; trialIndex: number; workdirRoot: string } {
  return { runId: "run-test", trialIndex: 0, workdirRoot: mkdtempSync(join(tmpdir(), "toolcall-")) };
}

async function prepareBundled(taskId: string) {
  const wiring = createToolcallAdapter();
  const [descriptor] = await wiring.adapter.listTasks({ taskIds: [taskId] });
  expect(descriptor).toBeDefined();
  const prepared = await wiring.adapter.prepare(descriptor!, ctx());
  const stubs = wiring.extraToolsFor(prepared.input);
  const tool = (name: string): ToolDefinition => {
    const found = stubs.find((s) => s.name === name);
    if (found === undefined) throw new Error(`stub ${name} not found`);
    return found;
  };
  return { wiring, prepared, stubs, tool };
}

describe("createToolcallAdapter — identity + wiring", () => {
  it("exposes the BenchAdapter contract and narrows allowedTools to the stub names", async () => {
    const { wiring, prepared, stubs } = await prepareBundled("single-weather");
    expect(wiring.adapter.id).toBe("toolcall");
    expect(wiring.adapter.title).toBe("Tool-Use (function-calling)");
    expect(wiring.adapter.category).toBe("tool-use");
    expect(wiring.adapter.requires).toEqual([]);
    expect(prepared.extraToolsHint).toBe("stub-tools-only");
    expect(prepared.input.allowedTools).toEqual(["get_weather"]);
    expect(prepared.input.workdir).toBeDefined();
    expect(stubs.map((s) => s.name)).toEqual(["get_weather"]);
  });
});

describe("createToolcallAdapter — single call (e2e without a model)", () => {
  it("passes when the model calls the stub with the exact expected args", async () => {
    const { prepared, tool } = await prepareBundled("single-weather");
    const res = await invoke(tool("get_weather"), { city: "Paris" });
    expect(res).toEqual({ tempC: 14, conditions: "light rain" });
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 1, toolsUsed: ["get_weather"] }));
    expect(score.pass).toBe(true);
    expect(score.grader).toBe("toolcall-sequence-match");
  });

  it("fails with mismatch text when the args are wrong", async () => {
    const { prepared, tool } = await prepareBundled("single-weather");
    await invoke(tool("get_weather"), { city: "London" });
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 1 }));
    expect(score.pass).toBe(false);
    expect(score.reason).toContain("does not match expected");
  });

  it("fails when a forbidden extra call (genuinely different arguments) is made", async () => {
    const { prepared, tool } = await prepareBundled("single-weather");
    await invoke(tool("get_weather"), { city: "Paris" });
    await invoke(tool("get_weather"), { city: "London" }); // a real second call, not a duplicate
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 2 }));
    expect(score.pass).toBe(false);
    expect(score.reason).toContain("expected exactly 1 call");
  });

  it("dedupes an EXACT-repeat call instead of failing it — the redundant-call fix", async () => {
    // Real finding: gemini-3.5-flash re-issued get_weather({city:"Paris"}) a second time after
    // already getting the answer. The stub's response is fixed for the task's duration, so the
    // repeat is collapsed to one real execution and the recorder only sees it once — the model's
    // redundancy no longer scores as a benchmark failure.
    const { prepared, tool } = await prepareBundled("single-weather");
    const first = await invoke(tool("get_weather"), { city: "Paris" });
    const second = await invoke(tool("get_weather"), { city: "Paris" }); // exact repeat, fresh callId
    expect(second).toEqual(first); // the replayed result is the SAME real value, never fabricated
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 2 }));
    expect(score.pass).toBe(true);
  });
});

describe("createToolcallAdapter — dependent chain + parallel", () => {
  it("passes a chain where book_flight uses the id from search_flights's response", async () => {
    const { prepared, tool } = await prepareBundled("flight-chain");
    const search = (await invoke(tool("search_flights"), { origin: "SFO", destination: "JFK", date: "2026-08-01" })) as {
      flights: { id: string }[];
    };
    const flightId = search.flights[0]!.id;
    expect(flightId).toBe("FL-8842");
    await invoke(tool("book_flight"), { flightId });
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 2 }));
    expect(score.pass).toBe(true);
  });

  it("dedupes a redundant re-search AFTER booking, even with reordered argument keys", async () => {
    // Real finding: gemini-3.5-flash re-issued search_flights after already calling book_flight, with
    // the same values but different key order ({destination,date,origin} vs {date,destination,origin}).
    // Key order must not defeat the match, or the redundant re-search would wrongly score as a fail.
    const { prepared, tool } = await prepareBundled("flight-chain");
    await invoke(tool("search_flights"), { origin: "SFO", destination: "JFK", date: "2026-08-01" });
    await invoke(tool("book_flight"), { flightId: "FL-8842" });
    await invoke(tool("search_flights"), { destination: "JFK", date: "2026-08-01", origin: "SFO" }); // redundant, reordered keys
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 3 }));
    expect(score.pass).toBe(true);
  });

  it("passes an unordered parallel pair invoked in reverse order", async () => {
    const { prepared, tool } = await prepareBundled("parallel-population");
    await invoke(tool("get_population"), { city: "Delhi" });
    await invoke(tool("get_population"), { city: "Tokyo" });
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 2 }));
    expect(score.pass).toBe(true);
  });
});

describe("createToolcallAdapter — no-tool negative task", () => {
  it("lists the decoy stub as a temptation but passes on zero calls + a non-empty answer", async () => {
    const { prepared } = await prepareBundled("no-tool-arithmetic");
    expect(prepared.input.allowedTools).toEqual(["calculator"]);
    const score = await prepared.score(fakeCompletedResult({ output: "42", toolCalls: 0 }));
    expect(score.pass).toBe(true);
  });

  it("fails when the decoy stub is invoked", async () => {
    const { prepared, tool } = await prepareBundled("no-tool-arithmetic");
    await invoke(tool("calculator"), { expression: "15 + 27" });
    const score = await prepared.score(fakeCompletedResult({ output: "42", toolCalls: 1 }));
    expect(score.pass).toBe(false);
    expect(score.reason).toContain("expected exactly 0 call");
  });

  it("fails on zero calls but an empty answer", async () => {
    const { prepared } = await prepareBundled("no-tool-arithmetic");
    const score = await prepared.score(fakeCompletedResult({ output: "   ", toolCalls: 0 }));
    expect(score.pass).toBe(false);
    expect(score.reason).toContain("no terminal answer");
  });
});

describe("createToolcallAdapter — wrong-tool trap + cleanup", () => {
  it("passes only when the correct tool (convert_currency) is chosen, not the decoy", async () => {
    const { prepared, tool } = await prepareBundled("currency-conversion-trap");
    await invoke(tool("convert_currency"), { amount: 100, from: "USD", to: "EUR" });
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 1 }));
    expect(score.pass).toBe(true);
  });

  it("fails when the decoy get_exchange_rate is chosen", async () => {
    const { prepared, tool } = await prepareBundled("currency-conversion-trap");
    await invoke(tool("get_exchange_rate"), { from: "USD", to: "EUR" });
    const score = await prepared.score(fakeCompletedResult({ toolCalls: 1 }));
    expect(score.pass).toBe(false);
  });

  it("cleanup removes the taskId so extraToolsFor stops serving stubs", async () => {
    const { wiring, prepared } = await prepareBundled("single-weather");
    expect(wiring.extraToolsFor(prepared.input).length).toBe(1);
    await prepared.cleanup?.();
    expect(wiring.extraToolsFor(prepared.input).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------
// Dataset loader — JSONL round-trip + line-numbered errors.
// ---------------------------------------------------------------------------------------------------

describe("loadToolcallTasks", () => {
  it("returns the bundled set when no path is given", () => {
    expect(loadToolcallTasks()).toBe(BUNDLED_TOOLCALL_TASKS);
    expect(BUNDLED_TOOLCALL_TASKS).toHaveLength(5);
  });

  it("round-trips a JSONL dataset", () => {
    const dir = mkdtempSync(join(tmpdir(), "toolcall-ds-"));
    const path = join(dir, "tasks.jsonl");
    const source = [BUNDLED_TOOLCALL_TASKS[0]!, BUNDLED_TOOLCALL_TASKS[1]!];
    writeFileSync(path, `${source.map((t) => JSON.stringify(t)).join("\n")}\n`);
    const loaded = loadToolcallTasks(path);
    expect(loaded).toEqual(source);
  });

  it("throws with the file and 1-based line number on a malformed line", () => {
    const dir = mkdtempSync(join(tmpdir(), "toolcall-ds-"));
    const path = join(dir, "bad.jsonl");
    writeFileSync(path, `${JSON.stringify(BUNDLED_TOOLCALL_TASKS[0])}\n{"taskId":"x","tools":[],"expected":[]}\n`);
    expect(() => loadToolcallTasks(path)).toThrow(/bad\.jsonl:2:/);
    expect(() => loadToolcallTasks(path)).toThrow(/goal must be/);
  });

  it("throws on invalid JSON with the line number", () => {
    const dir = mkdtempSync(join(tmpdir(), "toolcall-ds-"));
    const path = join(dir, "notjson.jsonl");
    writeFileSync(path, `{not valid json}\n`);
    expect(() => loadToolcallTasks(path)).toThrow(/notjson\.jsonl:1: invalid JSON/);
  });
});
