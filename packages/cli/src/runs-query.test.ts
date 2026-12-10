import { describe, expect, it } from "vitest";
import { globMatch, holds, needsOf, parseDuration, parseQuery, QueryError, type RunFacts } from "./runs-query.js";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const facts = (over: Partial<RunFacts> = {}): RunFacts => ({ status: "failed", entry: "billing-agent", thread: "thread-1", createdAtMs: NOW - 3_600_000, ...over });
const tree = (over: Partial<NonNullable<RunFacts["tree"]>> = {}): NonNullable<RunFacts["tree"]> =>
  ({ tokens: 1200, costUsd: 0.25, durationMs: 7000, tools: ["search_web"], models: ["fixture-model"], errors: ["Upstream Timeout while calling the billing system"], ...over });
function matches(query: string, run: RunFacts): boolean {
  return parseQuery(query, NOW).nodes.every((node) => holds(node, run));
}
function failure(query: string): QueryError {
  try { parseQuery(query, NOW); } catch (error) { if (error instanceof QueryError) return error; throw error; }
  throw new Error("expected a parse error");
}

describe("runs query parser", () => {
  it("parses status, entry, thread and quoted error text", () => {
    expect(matches("status:failed", facts())).toBe(true);
    expect(matches("status:succeeded", facts())).toBe(false);
    expect(matches("status:waiting_for_input", facts({ status: "waiting" }))).toBe(true);
    expect(matches("entry:billing-agent thread:thread-1", facts())).toBe(true);
    expect(matches("thread:thread-2", facts())).toBe(false);
    expect(matches('"upstream timeout"', facts({ tree: tree() }))).toBe(true);
    expect(matches('error:"no such text"', facts({ tree: tree() }))).toBe(false);
  });
  it("compares cost, tokens and duration with every operator", () => {
    const run = facts({ tree: tree() });
    expect(matches("cost>0.2 cost<0.3 cost>=0.25 cost<=0.25", run)).toBe(true);
    expect(matches("tokens>1200", run)).toBe(false);
    expect(matches("tokens>=1200 tokens<=1200", run)).toBe(true);
    expect(matches("duration>5s duration<8s duration>=7000ms duration<=7s", run)).toBe(true);
    expect(matches("duration>1m", run)).toBe(false);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("1w")).toBe(604_800_000);
    expect(parseDuration("5")).toBeUndefined();
  });
  it("matches tool and model by glob and feedback by key, value and score", () => {
    const run = facts({ tree: tree(), feedback: [{ key: "quality", score: 0.9, valueText: "good" }, { key: "ok", score: true, valueText: null }] });
    expect(matches("tool:search_* model:fixture-?odel", run)).toBe(true);
    expect(matches("tool:other", run)).toBe(false);
    expect(matches("feedback:quality feedback:quality=good", run)).toBe(true);
    expect(matches("feedback:quality=bad", run)).toBe(false);
    expect(matches("score(quality)>=0.8 score(ok)>=1", run)).toBe(true);
    expect(matches("score(quality)>0.95", run)).toBe(false);
  });
  it("resolves relative and absolute since and until against the injected clock", () => {
    expect(matches("since:2h", facts())).toBe(true);
    expect(matches("since:30m", facts())).toBe(false);
    expect(matches("until:30m", facts())).toBe(true);
    expect(matches("since:2026-06-01 until:2026-06-02", facts())).toBe(true);
    expect(failure("since:2026-02-31").message).toContain("column 7");
  });
  it("supports OR groups, nesting and negation", () => {
    expect(matches("(status:succeeded OR status:failed)", facts())).toBe(true);
    expect(matches("(status:succeeded OR status:cancelled)", facts())).toBe(false);
    expect(matches("-status:succeeded", facts())).toBe(true);
    expect(matches("-(status:failed OR status:cancelled)", facts())).toBe(false);
    expect(matches("(status:failed entry:billing-* OR (thread:x OR thread:thread-1))", facts())).toBe(true);
  });
  it("reports which terms need run detail", () => {
    const needs = (query: string) => needsOf(parseQuery(query, NOW).nodes[0]!);
    expect(needs("status:failed")).toEqual({ tree: false, feedback: false });
    expect(needs("cost>1")).toEqual({ tree: true, feedback: false });
    expect(needs("(feedback:a OR tool:b)")).toEqual({ tree: true, feedback: true });
  });
  it("bounds the query length, term count and nesting depth", () => {
    expect(failure(`error:${"x".repeat(2001)}`).message).toContain("2000 characters");
    expect(failure(Array.from({ length: 51 }, () => "status:failed").join(" ")).message).toContain("more than 50 terms");
    expect(parseQuery(Array.from({ length: 50 }, () => "status:failed").join(" "), NOW).termCount).toBe(50);
    expect(parseQuery(`${"(".repeat(8)}status:failed${")".repeat(8)}`, NOW).termCount).toBe(1);
    expect(failure(`${"(".repeat(9)}status:failed${")".repeat(9)}`).message).toContain("deeper than 8");
  });
  it("names the column of every parse error and suggests the misspelled field", () => {
    expect(failure("stauts:failed").message).toBe("Unknown field 'stauts' at column 1; did you mean 'status'?");
    expect(failure("status:failed entyr:x").message).toContain("column 15");
    expect(failure("status:nope").message).toContain("column 8");
    expect(failure("status:failed )").message).toContain("column 15");
    expect(failure("(status:failed").message).toContain("Missing ')'");
    expect(failure("status:failed OR status:cancelled").message).toContain("OR is only allowed inside parentheses");
    expect(failure("cost>abc").message).toContain("column 6");
    expect(failure("duration>5").message).toContain("unit");
    expect(failure('"open').message).toContain("Unterminated quote");
    expect(failure("   ").message).toContain("empty");
    expect(failure("()").message).toContain("Empty group");
  });
  it("matches globs literally and never builds a regular expression from the query", () => {
    expect(globMatch("bill*", "billing-agent")).toBe(true);
    expect(globMatch("*-agent", "billing-agent")).toBe(true);
    expect(globMatch("b?lling*t", "billing-agent")).toBe(true);
    expect(globMatch("a*b*c", "aXbYcZ")).toBe(false);
    expect(globMatch("a.c", "abc")).toBe(false);
    expect(globMatch("a.c", "a.c")).toBe(true);
    expect(globMatch("(a+)+$", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab")).toBe(false);
    expect(globMatch("*a*a*a*a*a*a*a*a*b", "a".repeat(5000))).toBe(false);
    expect(matches("entry:.*", facts())).toBe(false);
  });
});
