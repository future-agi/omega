import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileEvalRegistry, type AgentSpec, type EvalRunRecord, type EvalSuite, type EvalSuiteResult } from "@omega/core";
import * as stores from "./eval-registry-store.js";
import { evalHistoryCommand } from "./eval-history-command.js";

const agent: AgentSpec = { id: "history-agent", name: "History", instructions: "Answer.", model: "echo" };
const suite = { id: "history-suite", cases: [{ id: "yes", input: "yes" }, { id: "no", input: "no" }] } satisfies EvalSuite;
const result: EvalSuiteResult = {
  id: suite.id, passed: false, score: 0.5, passedCases: 1, failedCases: 1,
  caseResults: suite.cases.map((item, index) => ({
    id: item.id, input: item.input, passed: index === 0, score: index === 0 ? 1 : 0,
    runId: `case-run-${index}`, traceId: `case-trace-${index}`,
    output: { content: "answer", toolResults: [] } as unknown as EvalSuiteResult["caseResults"][number]["output"],
    judgeSpecs: [], judgeResults: [], traceEvents: []
  }))
};
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-eval-history-"));
  dirs.push(dir);
  const file = path.join(dir, "evals.json");
  const registry = new FileEvalRegistry(file);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const first = await registry.saveSuite({ suite });
    const latest = await registry.saveSuite({ suite: { ...suite, name: "Second version" } });
    const oldest = await registry.recordRun({ suite, suiteRecord: first, agent, result, label: "old" });
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const a = await registry.recordRun({ suite: latest.suite, suiteRecord: latest, agent, result, label: "a" });
    const b = await registry.recordRun({ suite: latest.suite, suiteRecord: latest, agent: { ...agent, id: "history-agent-b" }, result, label: "b" });
    expect(a.createdAt).toBe(b.createdAt);
    expect(Date.parse(a.createdAt)).toBeGreaterThan(Date.parse(oldest.createdAt));
    const otherSuite = { ...suite, id: "other-suite" };
    const other = await registry.recordRun({ suite: otherSuite, agent, result: { ...result, id: otherSuite.id } });
    const ordered = [a, b, other, oldest].sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    return { file, dir, first, latest, ordered };
  } finally { vi.useRealTimers(); }
}
function capture() {
  let text = "";
  return { io: { stdout: (chunk: string) => { text += chunk; } }, text: () => text };
}
function jsonl(text: string): EvalRunRecord[] {
  expect(text.endsWith("\n")).toBe(true);
  return text.trimEnd().split("\n").map((line) => JSON.parse(line) as EvalRunRecord);
}
function summary(run: EvalRunRecord) {
  return { id: run.id, suiteId: run.suiteId, suiteVersion: Object.hasOwn(run, "suiteVersion") ? run.suiteVersion : undefined,
    passedCases: run.passedCases, totalCases: run.passedCases + run.failedCases, score: run.score, createdAt: run.createdAt, label: Object.hasOwn(run, "label") ? run.label : undefined };
}

describe("omega eval history", () => {
  it("shows a run's label, and takes it in place of the id when one run has it", async () => {
    const { file, ordered } = await fixture();
    const by = (label: string) => ordered.find((run) => run.label === label)!;
    const list = capture();
    await evalHistoryCommand(["runs", "list", "--eval-store", file], list.io);
    expect(list.text()).toContain(`  ${by("a").createdAt}  label a\n`);
    expect(list.text().split("\n").filter((line) => line.includes("other-suite") && line.includes("label"))).toEqual([]);
    const run = async (...args: string[]) => { const out = capture(); return { code: await evalHistoryCommand(["runs", ...args, "--eval-store", file], out.io), text: out.text() }; };
    expect(await run("compare", "a", "b", "--json")).toEqual(await run("compare", by("a").id, by("b").id, "--json"));
    expect((await run("compare", "a", "b")).code).toBe(0);
    expect(await run("get", "old")).toEqual(await run("get", by("old").id));
    // Two runs with the label: neither is picked.
    await new FileEvalRegistry(file).recordRun({ suite, agent: { ...agent, id: "third" }, result, label: "a" });
    const both = await run("compare", "a", "b", "--fail-on-regression");
    expect(both.code).toBe(2);
    expect(both.text).toMatch(/^2 eval runs in .* have the label a\. Give the id of one: evalrun_\w+, evalrun_\w+\.\n$/);
    expect(await run("get", "none")).toEqual({ code: 1, text: `No eval run none in ${file}.\n` });
  });

  it("lists newest first with ascending id ties and stable JSON pages", async () => {
    const { file, ordered } = await fixture();
    const page = capture();
    expect(await evalHistoryCommand(["runs", "list", "--eval-store", file, "--limit", "2", "--offset", "1", "--json"], page.io)).toBe(0);
    expect(JSON.parse(page.text())).toEqual(JSON.parse(JSON.stringify({ store: file, runs: ordered.slice(1, 3).map(summary) })));
    const all = capture();
    expect(await evalHistoryCommand(["runs", "list", "--eval-store", file, "--json"], all.io)).toBe(0);
    expect(JSON.parse(all.text()).runs.map((run: { id: string }) => run.id)).toEqual(ordered.map((run) => run.id));
    const empty = capture();
    expect(await evalHistoryCommand(["runs", "list", "--eval-store", file, "--offset", "99", "--json"], empty.io)).toBe(0);
    expect(JSON.parse(empty.text())).toEqual({ store: file, runs: [] });
  });

  it("filters before paging and prints the exact remaining hint only when cut", async () => {
    const { file, ordered } = await fixture();
    const matches = ordered.filter((run) => run.suiteId === suite.id);
    const page = capture();
    expect(await evalHistoryCommand(["runs", "list", "--eval-store", file, "--suite", suite.id, "--limit", "1", "--offset", "1"], page.io)).toBe(0);
    expect(page.text()).toContain(matches[1]!.id);
    expect(page.text()).not.toContain(matches[0]!.id);
    expect(page.text()).toContain("1/2");
    expect(page.text()).toContain("score 0.5");
    expect(page.text()).toContain(matches[1]!.createdAt);
    expect(page.text()).toContain("1 more; use --offset 2\n");
    const last = capture();
    expect(await evalHistoryCommand(["runs", "list", "--eval-store", file, "--suite", suite.id, "--limit", "1000", "--offset", "0"], last.io)).toBe(0);
    expect(last.text()).not.toContain("more;");
  });

  it("gets the complete record as JSON and prints each case verdict as text", async () => {
    const { file, ordered } = await fixture();
    const run = ordered[0]!;
    const machine = capture();
    expect(await evalHistoryCommand(["runs", "get", run.id, "--eval-store", file, "--json"], machine.io)).toBe(0);
    expect(JSON.parse(machine.text())).toEqual({ store: file, run });
    const human = capture();
    expect(await evalHistoryCommand(["runs", "get", run.id, "--eval-store", file], human.io)).toBe(0);
    expect(human.text()).toContain(run.id);
    expect(human.text()).toContain("yes  PASS");
    expect(human.text()).toContain("no  FAIL");
  });

  it("exports full JSONL records in list order and supports suite filtering", async () => {
    const { file, ordered } = await fixture();
    const all = capture();
    expect(await evalHistoryCommand(["runs", "export", "--eval-store", file], all.io)).toBe(0);
    expect(jsonl(all.text())).toEqual(ordered);
    const filtered = capture();
    expect(await evalHistoryCommand(["runs", "export", "--eval-store", file, "--suite", suite.id, "--format", "jsonl"], filtered.io)).toBe(0);
    expect(jsonl(filtered.text())).toEqual(ordered.filter((run) => run.suiteId === suite.id));
    const empty = capture();
    expect(await evalHistoryCommand(["runs", "export", "--eval-store", file, "--suite", "absent"], empty.io)).toBe(0);
    expect(empty.text()).toBe("");
  });

  it("writes a new export file and never overwrites an existing file", async () => {
    const { file, dir, ordered } = await fixture();
    const destination = path.join(dir, "export.jsonl");
    const output = capture();
    expect(await evalHistoryCommand(["runs", "export", "--eval-store", file, "--out", destination], output.io)).toBe(0);
    expect(output.text()).toBe("");
    expect(jsonl(await readFile(destination, "utf8"))).toEqual(ordered);
    await writeFile(destination, "preserve\n");
    const refused = capture();
    expect(await evalHistoryCommand(["runs", "export", "--eval-store", file, "--out", destination], refused.io)).toBe(2);
    expect(refused.text()).toContain("--out");
    expect(await readFile(destination, "utf8")).toBe("preserve\n");
  });

  it("lists suite versions and resolves record ids or the latest suite version", async () => {
    const { file, first, latest } = await fixture();
    const listed = capture();
    expect(await evalHistoryCommand(["suites", "list", "--eval-store", file, "--json"], listed.io)).toBe(0);
    expect(JSON.parse(listed.text())).toEqual({ store: file, suites: [first, latest] });
    for (const [id, expected] of [[first.id, first], [suite.id, latest]] as const) {
      const output = capture();
      expect(await evalHistoryCommand(["suites", "get", id, "--eval-store", file, "--json"], output.io)).toBe(0);
      expect(JSON.parse(output.text())).toEqual({ store: file, suite: expected });
    }
    const human = capture();
    expect(await evalHistoryCommand(["suites", "get", suite.id, "--eval-store", file], human.io)).toBe(0);
    expect(human.text()).toContain(latest.id);
    expect(human.text()).toContain("v2");
    expect(human.text()).toContain("Second version");
  });

  it.each([
    ["runs", "list", "--limit", "0"], ["runs", "list", "--limit", "1001"],
    ["runs", "list", "--limit", "1.5"], ["runs", "list", "--limit", "1e2"],
    ["runs", "list", "--limit", "NaN"], ["runs", "list", "--limit"],
    ["runs", "list", "--offset", "-1"], ["runs", "list", "--offset", "0.5"],
    ["runs", "list", "--offset", "9007199254740992"], ["runs", "list", "--offset", ""],
    ["runs", "list", "--offset"], ["runs", "export", "--format", "json"],
    ["runs", "export", "--format"], ["runs", "get"], ["suites", "get"],
    ["runs", "get", "bad/id"], ["suites", "get", "bad\\id"],
    ["runs", "get", "bad id"], ["suites", "get", "x".repeat(201)],
    ["runs", "list", "--suite", "bad\nid"], ["runs", "list", "--suite", ""],
    ["runs", "export", "--suite", "bad/id"], ["runs", "export", "--suite"],
    ["runs", "export", "--out"], ["runs", "list", "--eval-store"],
    ["runs", "list", "--unknown"], ["suites", "export"],
    ["runs", "get", "one", "two"], ["runs", "list", "--limit", "1", "--limit", "2"]
  ])("rejects invalid arguments before opening the store: %j", async (...args: string[]) => {
    const open = vi.spyOn(stores, "withEvalRegistry");
    const output = capture();
    expect(await evalHistoryCommand(args, output.io)).toBe(2);
    expect(output.text()).toContain("error:");
    expect(open).not.toHaveBeenCalled();
  });

  it("returns exit 1 with a clear message for unknown run and suite ids", async () => {
    const { file } = await fixture();
    for (const kind of ["runs", "suites"]) {
      const output = capture();
      expect(await evalHistoryCommand([kind, "get", "absent", "--eval-store", file, "--json"], output.io)).toBe(1);
      expect(output.text()).toContain("absent");
      expect(output.text()).toContain("No eval");
    }
  });

  it("accepts a 200-character id and uses the shared default store", async () => {
    const open = vi.spyOn(stores, "withEvalRegistry").mockResolvedValue(1);
    expect(await evalHistoryCommand(["runs", "get", "x".repeat(200)], capture().io)).toBe(1);
    expect(open).toHaveBeenCalledWith(stores.DEFAULT_EVAL_RUN_STORE, expect.any(Function));
  });

  it("documents every history action without opening a store", async () => {
    const open = vi.spyOn(stores, "withEvalRegistry");
    const output = capture();
    expect(await evalHistoryCommand(["runs", "--help"], output.io)).toBe(0);
    for (const text of ["runs list", "runs get", "runs export", "suites list", "suites get", "--eval-store", "--limit", "--offset", "--format jsonl", "--out"]) expect(output.text()).toContain(text);
    expect(open).not.toHaveBeenCalled();
  });
});
