import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileEvalRegistry, type AgentSpec, type EvalSuite, type EvalSuiteResult } from "@omega/core";
import { evalHistoryCommand } from "./eval-history-command.js";
import * as stores from "./eval-registry-store.js";
import { parseJunitXml } from "./junit-xml.test-helper.js";

const agent: AgentSpec = { id: "compare-gate-agent", name: "Compare gate", instructions: "Answer.", model: "echo" };
const gate = "--fail-on-regression";
const artifacts = fileURLToPath(new URL("../../../.omega/", import.meta.url));
const dirs: string[] = [];

type CaseRow = { id: string; passed: boolean; score: number; error?: string; reason?: string };
const pass = (id: string, score = 1): CaseRow => ({ id, passed: true, score });
const fail = (id: string, reason = "expected a status"): CaseRow => ({ id, passed: false, score: 0, reason });
const errored = (id: string, error = "provider timed out"): CaseRow => ({ id, passed: false, score: 0, error });

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function workspace() {
  await mkdir(artifacts, { recursive: true });
  const dir = await mkdtemp(path.join(artifacts, "eval-compare-gate-"));
  dirs.push(dir);
  return dir;
}

async function history(...args: string[]) {
  let text = "";
  const code = await evalHistoryCommand(args, { stdout: (chunk) => { text += chunk; } });
  return { code, text };
}

async function fixture(left: CaseRow[], right: CaseRow[]) {
  const dir = await workspace();
  const file = path.join(dir, "evals.json");
  const registry = new FileEvalRegistry(file);
  async function record(rows: CaseRow[], side: "a" | "b") {
    const suite: EvalSuite = { id: "compare-gate-suite", cases: rows.map(({ id }) => ({ id, input: id })) };
    const passedCases = rows.filter(({ passed }) => passed).length;
    const result: EvalSuiteResult = {
      id: suite.id, passed: passedCases === rows.length, passedCases, failedCases: rows.length - passedCases,
      score: rows.reduce((total, { score }) => total + score, 0) / rows.length,
      caseResults: rows.map(({ id, passed, score, error, reason }, index) => {
        const runId = `run-${side}-${index}`;
        const traceId = `trace-${side}-${index}`;
        const judge = { id: "status-check", kind: "output.contains", weight: 1, required: true } as const;
        return {
          id, input: id, passed, score, runId, traceId,
          ...(error !== undefined ? { error } : {}),
          output: {
            id: runId, traceId, agentId: agent.id, sessionId: side, content: "answer",
            messages: [], toolResults: [], learningItems: [], memoriesWritten: []
          },
          judgeSpecs: reason === undefined ? [] : [{ ...judge, params: { text: "status" } }],
          judgeResults: reason === undefined ? [] : [{ ...judge, passed, score, reason }],
          traceEvents: []
        };
      })
    };
    const suiteRecord = await registry.saveSuite({ suite });
    return registry.recordRun({ suite, suiteRecord, agent, result });
  }
  const a = await record(left, "a");
  const b = await record(right, "b");
  return {
    dir, file, a, b,
    compare: (...flags: string[]) => history("runs", "compare", a.id, b.id, "--eval-store", file, ...flags)
  };
}

const mixed = () => fixture([pass("regression"), pass("timeout")], [fail("regression"), errored("timeout")]);

describe("omega eval runs compare gate", () => {
  it("exits 1 for a judged regression", async () => {
    const { compare } = await fixture([pass("status")], [fail("status")]);
    expect((await compare(gate)).code).toBe(1);
  });

  it("exits 3 for errors in B and marks only errored sides in JSON", async () => {
    const { compare } = await fixture(
      [pass("timeout"), errored("both")],
      [errored("timeout"), errored("both"), errored("new-error")]
    );
    const { code, text } = await compare(gate, "--json");
    expect(code).toBe(3);
    const result = JSON.parse(text);
    const erroredSide = { passed: false, score: 0, errored: true };
    expect(result.counts).toEqual({ fixed: 0, regressed: 0, scoreChanged: 0, unchanged: 0, onlyInA: 0, onlyInB: 0, errored: 3 });
    expect(result.cases).toEqual([
      { id: "timeout", a: { passed: true, score: 1 }, b: erroredSide, change: "errored" },
      { id: "both", a: erroredSide, b: erroredSide, change: "errored" },
      { id: "new-error", a: null, b: erroredSide, change: "errored" }
    ]);
  });

  it("exits 1 when a regression and an error coexist", async () => {
    const { compare } = await mixed();
    expect((await compare(gate)).code).toBe(1);
  });

  it("exits 0 for improvements and score changes only", async () => {
    const { compare } = await fixture([fail("improvement"), pass("score", 0.5)], [pass("improvement"), pass("score", 0.75)]);
    const { code, text } = await compare(gate, "--json");
    expect(code).toBe(0);
    expect(JSON.parse(text).cases.map((entry: { change: string }) => entry.change)).toEqual(["fixed", "changed score"]);
  });

  it("exits 0 for the same regression and error without the gate flag", async () => {
    const { compare } = await mixed();
    expect((await compare()).code).toBe(0);
  });

  it("reports an unknown run as exit 2 with the gate flag and exit 1 without it", async () => {
    const { file, a } = await fixture([pass("status")], [pass("status")]);
    for (const [flags, exitCode] of [[[gate], 2], [[], 1]] as const) {
      const { code, text } = await history("runs", "compare", a.id, "absent", "--eval-store", file, ...flags);
      expect(code).toBe(exitCode);
      expect(text).toContain(`No eval run absent in ${file}.`);
    }
  });

  it("reports an unreadable store as exit 2 with the gate flag and exit 1 without it", async () => {
    const file = path.join(await workspace(), "broken.json");
    await writeFile(file, "not JSON", "utf8");
    for (const [flags, exitCode] of [[[gate], 2], [[], 1]] as const) {
      const { code, text } = await history("runs", "compare", "a", "b", "--eval-store", file, ...flags);
      expect(code).toBe(exitCode);
      expect(text).toContain("error: could not read eval history");
    }
  });

  it.each(["list", "get", "export"].flatMap((action) =>
    [[gate], ["--junit", "report.xml"]].map((flags) => ({ action, flag: flags[0]!, flags }))
  ))("refuses $flag on runs $action before opening the store", async ({ action, flag, flags }) => {
    const open = vi.spyOn(stores, "withEvalRegistry");
    const { code, text } = await history("runs", action, ...(action === "get" ? ["a"] : []), ...flags);
    expect(code).toBe(2);
    expect(text).toContain(`error: Unknown, unsupported or repeated option ${flag}.`);
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses a duplicate --junit flag before opening the store", async () => {
    const open = vi.spyOn(stores, "withEvalRegistry");
    const { code, text } = await history("runs", "compare", "a", "b", "--junit", "one.xml", "--junit", "two.xml");
    expect(code).toBe(2);
    expect(text).toContain("error: Unknown, unsupported or repeated option --junit.");
    expect(open).not.toHaveBeenCalled();
  });

  it("prints B ERRORED and appends the positive error count", async () => {
    const { compare } = await fixture([pass("timeout")], [errored("timeout")]);
    const { text } = await compare();
    expect(text).toContain("timeout  A PASS score 1  B ERRORED  errored\n");
    expect(text).toMatch(/, only in B: 0, errored: 1\n$/u);
  });

  it("omits the error count when B has no errors", async () => {
    const { compare } = await fixture([errored("recovery")], [pass("recovery")]);
    const { text } = await compare();
    expect(text).toMatch(/, only in B: 0\n$/u);
    expect(text).not.toContain(", errored:");
  });

  it("writes a JUnit report with outcomes, run ids, escaped names and redacted errors", async () => {
    const hostileId = `case <&> "double" 'single'\nline\ttab`;
    const token = "sk-" + "A1b2".repeat(10);
    const reason = "missing <order> & status";
    const { dir, a, b, compare } = await fixture(
      [pass("regression"), pass("timeout"), pass("removed"), fail(hostileId), pass("score", 0.5)],
      [fail("regression", reason), errored("timeout", `provider timed out for ${token}`), pass(hostileId), pass("score", 0.75)]
    );
    const destination = path.join(dir, "ci", "report.xml");
    expect((await compare("--junit", destination)).code).toBe(0);
    const xml = await readFile(destination, "utf8");
    expect(xml).not.toContain(token);
    const report = parseJunitXml(xml);
    expect(report).toMatchObject({
      tests: 5, failures: 1, errors: 1, skipped: 1,
      properties: { runA: a.id, runB: b.id }
    });
    const cases = new Map(report.cases.map((entry) => [entry.name, entry]));
    expect(cases.get("regression")?.failure).toEqual({ type: "regressed", message: `passed in A, failed in B: status-check: ${reason}` });
    expect(cases.get("timeout")?.error).toEqual({ type: "errored", message: "provider timed out for [redacted]" });
    expect(cases.get("removed")?.skipped).toMatchObject({ type: "only in A" });
    expect(cases.get(hostileId)).toEqual({ name: hostileId, classname: b.suiteId, systemOut: "fixed: A failed, score 0; B passed, score 1" });
    expect(cases.get("score")).toEqual({ name: "score", classname: b.suiteId, systemOut: "changed score: A passed, score 0.5; B passed, score 0.75" });
  });

  describe("a case in only one run", () => {
    const reason = "expected a status";
    const junitOf = async (dir: string, compare: (...flags: string[]) => Promise<{ code: number; text: string }>, ...flags: string[]) => {
      const destination = path.join(dir, "new-case.xml");
      const result = await compare(...flags, "--junit", destination);
      return { ...result, report: parseJunitXml(await readFile(destination, "utf8")) };
    };

    it("counts a case new in B that failed there as a regression: exit 1, a JUnit failure, and new in B: failed in text and JSON", async () => {
      const { dir, compare } = await fixture([pass("kept")], [pass("kept"), fail("new-fail", reason)]);
      const { code, report } = await junitOf(dir, compare, gate);
      expect(code).toBe(1);
      expect(report).toMatchObject({ tests: 2, failures: 1, errors: 0, skipped: 0 });
      const entry = report.cases.find((item) => item.name === "new-fail");
      expect(entry?.failure).toEqual({ type: "new in B", message: `not in A, failed in B: status-check: ${reason}` });
      const json = await compare(gate, "--json");
      expect(json.code).toBe(1);
      const result = JSON.parse(json.text);
      expect(result.cases).toContainEqual({ id: "new-fail", a: null, b: { passed: false, score: 0 }, change: "new in B: failed" });
      expect(result.counts).toMatchObject({ regressed: 1, onlyInB: 0, errored: 0 });
      const text = await compare(gate);
      expect(text.code).toBe(1);
      expect(text.text).toContain("new-fail  A -  B FAIL score 0  new in B: failed\n");
      expect(text.text).toMatch(/regressed: 1, .*only in B: 0\n$/u);
      expect((await compare()).code).toBe(0);
    });

    it("counts a case new in B that errored there as errored: exit 3 and a JUnit error", async () => {
      const { dir, compare } = await fixture([pass("kept")], [pass("kept"), errored("new-error")]);
      const { code, report } = await junitOf(dir, compare, gate);
      expect(code).toBe(3);
      expect(report).toMatchObject({ tests: 2, failures: 0, errors: 1, skipped: 0 });
      expect(report.cases.find((item) => item.name === "new-error")?.error).toEqual({ type: "errored", message: "provider timed out" });
      const result = JSON.parse((await compare(gate, "--json")).text);
      expect(result.cases).toContainEqual({ id: "new-error", a: null, b: { passed: false, score: 0, errored: true }, change: "errored" });
      expect((await compare(gate)).text).toContain("new-error  A -  B ERRORED  errored\n");
    });

    it("a case new in B that failed outranks one new in B that errored: exit 1", async () => {
      const { compare } = await fixture([pass("kept")], [pass("kept"), fail("new-fail", reason), errored("new-error")]);
      expect((await compare(gate)).code).toBe(1);
    });

    it("reads a case new in B that passed as only in B, not a regression: exit 0 and a passed JUnit case", async () => {
      const { dir, compare } = await fixture([pass("kept")], [pass("kept"), pass("new-pass")]);
      const { code, report } = await junitOf(dir, compare, gate);
      expect(code).toBe(0);
      expect(report).toMatchObject({ tests: 2, failures: 0, errors: 0, skipped: 0 });
      const result = JSON.parse((await compare(gate, "--json")).text);
      expect(result.cases).toContainEqual({ id: "new-pass", a: null, b: { passed: true, score: 1 }, change: "only in B" });
      expect(result.counts).toMatchObject({ regressed: 0, onlyInB: 1 });
      expect((await compare(gate)).text).toContain("new-pass  A -  B PASS score 1  only in B\n");
    });

    it("reports a case dropped from B as only in A and skipped in JUnit, which is not a regression: exit 0", async () => {
      const { dir, compare } = await fixture([pass("kept"), pass("dropped")], [pass("kept")]);
      const { code, report } = await junitOf(dir, compare, gate);
      expect(code).toBe(0);
      expect(report).toMatchObject({ tests: 2, failures: 0, errors: 0, skipped: 1 });
      expect(report.cases.find((item) => item.name === "dropped")?.skipped).toEqual({ type: "only in A", message: "the case is not in run B" });
      const result = JSON.parse((await compare(gate, "--json")).text);
      expect(result.cases).toContainEqual({ id: "dropped", a: { passed: true, score: 1 }, b: null, change: "only in A" });
      expect(result.counts).toMatchObject({ regressed: 0, onlyInA: 1 });
      expect((await compare(gate)).text).toContain("dropped  A PASS score 1  B -  only in A\n");
    });
  });

  it("exits 2 with a write diagnostic when the JUnit destination is a directory", async () => {
    const { dir, compare } = await mixed();
    const { code, text } = await compare(gate, "--junit", dir);
    expect(code).toBe(2);
    expect(text).toContain("error: --junit could not write");
  });
});
