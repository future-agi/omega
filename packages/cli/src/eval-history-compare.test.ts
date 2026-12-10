import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileEvalRegistry, type AgentSpec, type EvalRunRecord, type EvalSuite, type EvalSuiteResult } from "@omega/core";
import * as stores from "./eval-registry-store.js";
import { evalHistoryCommand } from "./eval-history-command.js";

const agent: AgentSpec = { id: "compare-agent", name: "Compare", instructions: "Answer.", model: "echo" };
type CaseRow = [id: string, passed: boolean, score: number];
const left: CaseRow[] = [["fixed-case", false, 0], ["regressed-case", true, 1], ["same-case", true, 1], ["score-case", true, 0.5], ["left-case", false, 0]];
const right: CaseRow[] = [["score-case", true, 0.75], ["same-case", true, 1], ["regressed-case", false, 0], ["fixed-case", true, 1], ["right-case", true, 1]];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function fixture(differentSuite = false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-eval-compare-"));
  dirs.push(dir);
  const file = path.join(dir, "evals.json");
  const registry = new FileEvalRegistry(file);
  async function record(rows: CaseRow[], suiteId: string) {
    const suite: EvalSuite = { id: suiteId, cases: rows.map(([id]) => ({ id, input: id })) };
    const passedCases = rows.filter(([, passed]) => passed).length;
    const result: EvalSuiteResult = {
      id: suite.id, passed: passedCases === rows.length, passedCases, failedCases: rows.length - passedCases,
      score: rows.reduce((total, [, , score]) => total + score, 0) / rows.length,
      caseResults: rows.map(([id, passed, score]) => ({
        id, input: id, passed, score, runId: `run-${id}`, traceId: `trace-${id}`,
        output: { content: "answer", toolResults: [] } as unknown as EvalSuiteResult["caseResults"][number]["output"],
        judgeSpecs: [], judgeResults: [], traceEvents: []
      }))
    };
    const suiteRecord = await registry.saveSuite({ suite });
    return registry.recordRun({ suite, suiteRecord, agent, result });
  }
  const a = await record(left, "compare-suite");
  const b = await record(right, differentSuite ? "different-suite" : "compare-suite");
  return { file, a, b };
}
function capture() {
  let text = "";
  return { io: { stdout: (chunk: string) => { text += chunk; } }, text: () => text };
}
function summary(run: EvalRunRecord) {
  return { id: run.id, suiteId: run.suiteId, suiteVersion: Object.hasOwn(run, "suiteVersion") ? run.suiteVersion : undefined,
    passedCases: run.passedCases, totalCases: run.passedCases + run.failedCases, score: run.score, createdAt: run.createdAt };
}

describe("omega eval runs compare", () => {
  it("matches by id, prints changes and reports exact counts with both run headers", async () => {
    const { file, a, b } = await fixture();
    const output = capture();
    expect(await evalHistoryCommand(["runs", "compare", a.id, b.id, "--eval-store", file], output.io)).toBe(0);
    const text = output.text();
    expect(text).toContain(`A ${a.id}  ${a.suiteId} v1  3/5  score 0.5`);
    expect(text).toContain(`B ${b.id}  ${b.suiteId} v2  4/5  score 0.75`);
    expect(text).toContain("score delta (B - A): 0.25\n");
    expect(text).toContain("fixed-case  A FAIL score 0  B PASS score 1  fixed\n");
    expect(text).toContain("regressed-case  A PASS score 1  B FAIL score 0  regressed\n");
    expect(text).toContain("score-case  A PASS score 0.5  B PASS score 0.75  changed score\n");
    expect(text).toContain("left-case  A FAIL score 0  B -  only in A\n");
    expect(text).toContain("right-case  A -  B PASS score 1  only in B\n");
    expect(text).not.toContain("same-case");
    expect(text).toContain("fixed: 1, regressed: 1, score changed: 1, unchanged: 1, only in A: 1, only in B: 1\n");
    expect(text).not.toContain("warning:");
  });

  it("emits one JSON object with run summaries, all matched cases and explicit absent sides", async () => {
    const { file, a, b } = await fixture();
    const output = capture();
    expect(await evalHistoryCommand(["runs", "compare", a.id, b.id, "--json", "--eval-store", file], output.io)).toBe(0);
    expect(JSON.parse(output.text())).toEqual({
      a: summary(a), b: summary(b),
      cases: [
        { id: "fixed-case", a: { passed: false, score: 0 }, b: { passed: true, score: 1 }, change: "fixed" },
        { id: "regressed-case", a: { passed: true, score: 1 }, b: { passed: false, score: 0 }, change: "regressed" },
        { id: "same-case", a: { passed: true, score: 1 }, b: { passed: true, score: 1 }, change: "unchanged" },
        { id: "score-case", a: { passed: true, score: 0.5 }, b: { passed: true, score: 0.75 }, change: "changed score" },
        { id: "left-case", a: { passed: false, score: 0 }, b: null, change: "only in A" },
        { id: "right-case", a: null, b: { passed: true, score: 1 }, change: "only in B" }
      ],
      counts: { fixed: 1, regressed: 1, scoreChanged: 1, unchanged: 1, onlyInA: 1, onlyInB: 1, errored: 0 }
    });
  });

  it("compares a run to itself without changed rows", async () => {
    const { file, a } = await fixture();
    const output = capture();
    expect(await evalHistoryCommand(["runs", "compare", a.id, a.id, "--eval-store", file, "--json"], output.io)).toBe(0);
    const result = JSON.parse(output.text()) as { counts: unknown; cases: { change: string }[] };
    expect(result.counts).toEqual({ fixed: 0, regressed: 0, scoreChanged: 0, unchanged: 5, onlyInA: 0, onlyInB: 0, errored: 0 });
    expect(result.cases.every((item) => item.change === "unchanged")).toBe(true);
  });

  it("returns exit 1 for an unknown id on either side", async () => {
    const { file, a } = await fixture();
    for (const ids of [["absent", a.id], [a.id, "absent"]]) {
      const output = capture();
      expect(await evalHistoryCommand(["runs", "compare", ...ids, "--eval-store", file], output.io)).toBe(1);
      expect(output.text()).toContain("No eval run absent");
    }
  });

  const invalid: [label: string, idsAndFlags: string[]][] = [
    ["missing both", []], ["missing B", ["valid"]], ["extra id", ["a", "b", "c"]],
    ["bad A", ["bad/id", "valid"]], ["bad B", ["valid", "bad/id"]],
    ["backslash B", ["valid", "bad\\id"]], ["whitespace B", ["valid", "bad id"]],
    ["empty B", ["valid", ""]], ["long B", ["valid", "x".repeat(201)]],
    ["suite filter", ["a", "b", "--suite", "suite"]], ["limit", ["a", "b", "--limit", "1"]]
  ];
  it.each(invalid)("rejects %s before opening the store", async (_label, args) => {
    const open = vi.spyOn(stores, "withEvalRegistry");
    const output = capture();
    expect(await evalHistoryCommand(["runs", "compare", ...args], output.io)).toBe(2);
    expect(output.text()).toContain("error:");
    expect(open).not.toHaveBeenCalled();
  });

  it("allows different suites with exactly one human warning and keeps JSON parseable", async () => {
    const { file, a, b } = await fixture(true);
    const human = capture();
    expect(await evalHistoryCommand(["runs", "compare", a.id, b.id, "--eval-store", file], human.io)).toBe(0);
    const warnings = human.text().split("\n").filter((line) => line.startsWith("warning:"));
    expect(warnings).toEqual([`warning: comparing different suites: ${a.suiteId} and ${b.suiteId}.`]);
    expect(human.text()).toContain("fixed: 1");
    const machine = capture();
    expect(await evalHistoryCommand(["runs", "compare", a.id, b.id, "--eval-store", file, "--json"], machine.io)).toBe(0);
    expect(JSON.parse(machine.text())).toMatchObject({ a: { suiteId: a.suiteId }, b: { suiteId: b.suiteId } });
  });

  it("documents compare without opening a store", async () => {
    const open = vi.spyOn(stores, "withEvalRegistry");
    const output = capture();
    expect(await evalHistoryCommand(["runs", "--help"], output.io)).toBe(0);
    expect(output.text()).toContain("omega eval runs compare <runA> <runB> [--eval-store <path>] [--json]");
    expect(open).not.toHaveBeenCalled();
  });
});
