// Runs the LangGraph goto oracle (sdks/python/omega_bridge/fixtures/langgraph-python/goto_oracle.py) in the langgraph-python fixture venv and
// compares what LangGraph did with the expectations of packages/core/src/workflow-goto-table.test.ts: per graph, mode and resume form, the
// node runs after the resume, the nodes left waiting (the asks the invocation reported as interrupts) and the interrupt count; and, for the
// loop, the totals of resuming until nothing waits. Deterministic: no model, no network. Needs the venv setup-venvs.sh makes
// (OMEGA_PYTHON_FIXTURE_VENVS); without it the test is skipped and says so, which is not a pass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ORACLE = path.join(REPO, "sdks/python/omega_bridge/fixtures/langgraph-python/goto_oracle.py");
const EXPECTED = path.join(REPO, "packages/core/src/workflow-goto-table.test.ts");
const SEQUENCE_ROWS = path.join(REPO, "packages/core/src/workflow-goto-oracle-rows.test.ts");
const VENVS = process.env.OMEGA_PYTHON_FIXTURE_VENVS;
const PYTHON = VENVS === undefined ? undefined : path.join(VENVS, "langgraph-python", "bin", "python");
const skip = PYTHON === undefined || !existsSync(PYTHON)
  ? "SKIPPED, not passed: OMEGA_PYTHON_FIXTURE_VENVS must name the directory setup-venvs.sh filled (it holds langgraph-python/bin/python)"
  : false;

/** The rows of a `const NAME: ... = [ [...], ... ];` literal in the test file, each row read as JSON once its object keys are quoted. */
function rowsOf(source, name) {
  const start = source.indexOf(`const ${name}:`);
  assert.ok(start >= 0, `${name} is not in workflow-goto-table.test.ts`);
  const body = source.slice(source.indexOf("= [", start) + 2, source.indexOf("\n];", start) + 2);
  return body.split("\n").filter((line) => /^\s*\["/.test(line)).map((line) => JSON.parse(line.trim().replace(/,$/, "").replace(/([{,]\s*)(\w+):/g, '$1"$2":')));
}

function oracle() {
  const result = spawnSync(PYTHON, ["-I", "-B", ORACLE], { cwd: REPO, env: { PATH: process.env.PATH, HOME: process.env.HOME ?? "" }, encoding: "utf8", timeout: 300_000 });
  assert.equal(result.status, 0, `${result.stdout?.slice(-1000)}${result.stderr?.slice(-3000)}`);
  const lines = result.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  return { cases: lines.filter((line) => line.drain !== true && line.sequence !== true), drains: lines.filter((line) => line.drain === true), sequences: lines.filter((line) => line.sequence === true) };
}

test("the oracle runs and covers every graph the table names", { skip }, () => {
  const { cases, drains } = oracle();
  const table = rowsOf(readFileSync(EXPECTED, "utf8"), "TABLE");
  assert.ok(table.length >= 36, `expected at least 36 table rows, read ${table.length}`);
  assert.deepEqual([...new Set(cases.map((row) => row.graph))].sort(), [...new Set(table.map((row) => row[0]))].sort());
  assert.ok(drains.length >= 3);
});

test("LangGraph does what every row of workflow-goto-table.test.ts expects", { skip }, () => {
  const { cases } = oracle();
  const table = rowsOf(readFileSync(EXPECTED, "utf8"), "TABLE");
  const problems = [];
  for (const [graph, mode, goto, runs, waiting] of table) {
    // The table's "goto" rows give no answer; its other rows answer the wait (the oracle's bare resume value).
    const form = mode === "goto" ? "none" : "bare";
    const found = cases.find((row) => row.graph === graph && row.mode === mode && row.goto === goto && row.form === form);
    if (found === undefined) { problems.push(`${graph} ${mode} ${goto}: the oracle has no such case`); continue; }
    const asked = [...new Set(found.interrupts.map(([, value]) => value.asked))].sort();
    // The oracle's subgraph node runs its inner node "sx"; the table counts the subworkflow step "sub" that holds it.
    const actual = { runs: Object.fromEntries(Object.entries(found.runs).map(([node, count]) => [node === "sx" ? "sub" : node, count]).sort()), waiting: asked, interrupts: found.interrupts.length };
    const expected = { runs, waiting: [...waiting].sort(), interrupts: waiting.length };
    try { assert.deepEqual(actual, expected); } catch { problems.push(`${graph} ${mode} ${goto}: LangGraph ${JSON.stringify(actual)}, table ${JSON.stringify(expected)}`); }
  }
  assert.deepEqual(problems, []);
});

test("B204: LangGraph reports a goto target's interrupt in the invocation but not in get_state", { skip }, () => {
  const { cases } = oracle();
  const row = cases.find(({ graph, mode, goto, form }) => graph === "seq" && mode === "goto" && goto === "w" && form === "none");
  assert.ok(row, "the seq goto-only control is present");
  assert.deepEqual(row.interrupts.map(([, value]) => value.asked).sort(), ["ask", "w"]);
  assert.deepEqual(row.final.tasks, ["ask"]);
  assert.deepEqual(row.final.next, ["ask"]);
});

test("LangGraph's loop drain totals are the ones the table expects", { skip }, () => {
  const { drains } = oracle();
  const expected = rowsOf(readFileSync(EXPECTED, "utf8"), "DRAIN");
  assert.equal(expected.length, 3);
  for (const [graph, mode, goto, calls, runs] of expected) {
    const found = drains.find((row) => row.graph === graph && row.mode === mode && row.goto === goto);
    assert.ok(found, `${graph} ${mode} ${goto}: the oracle has no such drain`);
    assert.deepEqual({ calls: found.calls, runs: found.runs }, { calls, runs }, `${graph} ${mode} ${goto}`);
  }
});

test("LangGraph does what every row of workflow-goto-oracle-rows.test.ts expects", { skip }, () => {
  const { sequences } = oracle();
  const expected = rowsOf(readFileSync(SEQUENCE_ROWS, "utf8"), "ROWS");
  assert.ok(expected.length >= 55, `expected at least 55 command-sequence rows, read ${expected.length}`);
  const problems = [];
  for (const [graph, commands, runs, waiting] of expected) {
    const found = sequences.find((row) => row.graph === graph && JSON.stringify(row.commands) === JSON.stringify(commands));
    if (found === undefined) { problems.push(`${graph} ${commands.join(" > ")}: the oracle has no such sequence`); continue; }
    // LangGraph runs the body of a wait that stays pending again on every call, so the rows leave w2 of twowaits out.
    const counted = Object.fromEntries(Object.entries(found.runs).filter(([node]) => !(graph === "twowaits" && node === "w2")));
    try { assert.deepEqual({ runs: counted, waiting: found.waiting }, { runs, waiting }); } catch { problems.push(`${graph} ${commands.join(" > ")}: LangGraph ${JSON.stringify({ runs: counted, waiting: found.waiting })}, row ${JSON.stringify({ runs, waiting })}`); }
  }
  assert.deepEqual(problems, []);
});

test("LangGraph does what the DIFFERENCES rows of workflow-goto-oracle-rows.test.ts say it does", { skip }, () => {
  const { sequences } = oracle();
  const rows = rowsOf(readFileSync(SEQUENCE_ROWS, "utf8"), "DIFFERENCES");
  assert.ok(rows.length >= 26, `expected at least 26 difference rows, read ${rows.length}`);
  const problems = [];
  for (const [graph, commands, counted, , , runs, waiting] of rows) {
    const found = sequences.find((row) => row.graph === graph && JSON.stringify(row.commands) === JSON.stringify(commands));
    if (found === undefined) { problems.push(`${graph} ${commands.join(" > ")}: the oracle has no such sequence`); continue; }
    const actual = { runs: counted === "whole" ? found.runs_with_first : found.runs, waiting: found.waiting };
    try { assert.deepEqual(actual, { runs, waiting }); } catch { problems.push(`${graph} ${commands.join(" > ")}: LangGraph ${JSON.stringify(actual)}, row ${JSON.stringify({ runs, waiting })}`); }
  }
  assert.deepEqual(problems, []);
});
