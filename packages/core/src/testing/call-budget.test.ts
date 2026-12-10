import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "../types.js";
import { withCallBudget, type CallBudgetOptions } from "./call-budget.js";
import { scriptedModel } from "./scripted-model.js";

const request = (text: string): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: text }],
  tools: [],
  modalities: ["text"]
});

const dirs: string[] = [];
const tempFile = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-call-budget-"));
  dirs.push(dir);
  return join(dir, name);
};
const readLines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

afterEach(() => {
  delete process.env.OMEGA_LIVE_SPEND_LOG;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("withCallBudget", () => {
  it("refuses the call past maxCalls before it reaches the provider, and logs one JSON line per call", async () => {
    const log = tempFile("spend.jsonl");
    process.env.OMEGA_LIVE_SPEND_LOG = log;
    const inner = scriptedModel({ id: "inner", stream: true, turns: [{ content: "a", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }, "b", "c"] });
    const capped = withCallBudget(inner, { maxCalls: 2, label: "unit" });
    expect(capped.id).toBe("inner");
    expect(capped.supports).toEqual(["text"]);
    expect(capped.stream).toBeUndefined();
    await capped.generate(request("1"));
    await capped.generate(request("2"));
    await expect(capped.generate(request("3"))).rejects.toThrow('Live call budget: "unit" may make at most 2 model call(s); refusing call 3.');
    expect(inner.calls).toBe(2);
    expect(capped.calls).toBe(2);
    expect(capped.usage).toEqual({ inputTokens: 5, outputTokens: 1, totalTokens: 6 });
    const lines = readLines(log);
    expect(lines.map(({ label, model, calls, usage }) => ({ label, model, calls, usage }))).toEqual([
      { label: "unit", model: "inner", calls: 1, usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } },
      { label: "unit", model: "inner", calls: 2, usage: null }
    ]);
    expect(lines.every((line) => !Number.isNaN(Date.parse(String(line.at))))).toBe(true);
    expect(Object.keys(lines[0]!)).toEqual(["at", "label", "model", "calls", "usage"]);
  });

  it("keeps the refusal wording a cookbook test matches", async () => {
    const capped = withCallBudget(scriptedModel({ turns: ["a", "b", "c"] }), { label: "45-triage-handoff-desk" });
    await capped.generate(request("1"));
    await capped.generate(request("2"));
    await expect(capped.generate(request("3"))).rejects.toThrow(/Live call budget: .* may make at most 2 model call\(s\); refusing call 3\./);
  });

  it("logs a failed call with its error and null usage, to the spendLog option", async () => {
    const log = tempFile("explicit.jsonl");
    const capped = withCallBudget(scriptedModel({ id: "flaky", turns: [new Error("vendor said 503")] }), { label: "x", spendLog: log });
    await expect(capped.generate(request("1"))).rejects.toThrow("vendor said 503");
    expect(readLines(log).map(({ calls, usage, error }) => ({ calls, usage, error }))).toEqual([{ calls: 1, usage: null, error: "vendor said 503" }]);
  });

  it("names the run by label, else by the entry script's folder; the cookbook helper's old option is gone", async () => {
    const log = tempFile("labels.jsonl");
    process.env.OMEGA_LIVE_SPEND_LOG = log;
    await withCallBudget(scriptedModel({ turns: ["a"] }), { label: "named" }).generate(request("1"));
    await withCallBudget(scriptedModel({ turns: ["a"] })).generate(request("1"));
    // JavaScript callers get no type error, so pin that the removed `cookbook` option names nothing.
    const legacy = { cookbook: "03-cli-spec-agent" } as unknown as CallBudgetOptions;
    await withCallBudget(scriptedModel({ turns: ["a"] }), legacy).generate(request("1"));
    const labels = readLines(log).map((line) => line.label);
    expect(labels[0]).toBe("named");
    expect(typeof labels[1]).toBe("string");
    expect(String(labels[1]).length).toBeGreaterThan(0);
    expect(labels[2]).toBe(labels[1]);
  });

  it("reads the spend log variable at call time and writes nothing without one", async () => {
    const capped = withCallBudget(scriptedModel({ turns: ["a", "b"] }), { label: "late" });
    await capped.generate(request("1"));
    const log = tempFile("late.jsonl");
    process.env.OMEGA_LIVE_SPEND_LOG = log;
    await capped.generate(request("2"));
    expect(readLines(log).map((line) => line.calls)).toEqual([2]);
  });

  it("counts a streamed call once, logs its usage, when stream is asked for", async () => {
    const log = tempFile("stream.jsonl");
    const inner = scriptedModel({ id: "streamy", stream: true, turns: [{ content: "one two", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }, "b"] });
    const capped = withCallBudget(inner, { maxCalls: 1, label: "s", spendLog: log, stream: true });
    expect(typeof capped.stream).toBe("function");
    const kinds: string[] = [];
    for await (const event of capped.stream!(request("1"))) kinds.push(event.kind);
    expect(kinds).toContain("model.stream.delta");
    expect(capped.calls).toBe(1);
    expect(capped.usage.totalTokens).toBe(5);
    expect(readLines(log).map((line) => line.calls)).toEqual([1]);
    await expect((async () => { for await (const _ of capped.stream!(request("2"))) void _; })()).rejects.toThrow("refusing call 2");
  });

  it("does not stream when the provider cannot, even with stream asked for", () => {
    expect(withCallBudget(scriptedModel({ turns: ["a"] }), { stream: true }).stream).toBeUndefined();
  });

});
