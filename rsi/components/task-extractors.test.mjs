// Agent-visible task extractors (known issue #84, r3): the staged copy of a task file keeps what the unsandboxed runner gives the
// agent and nothing the gate grades against. Run: node --test rsi/components/task-extractors.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { REFERENCE_FIELDS } from "../runtime/omega-org/task-reference.mjs";
import { extractArcTask, extractFinanceTasks, extractGaiaTasks } from "./task-extractors.mjs";
import { copyReferenceFreeTaskDir, candidateLaneRequest } from "./canary-sandbox.mjs";

const GOLD = "GOLD-ANSWER-91c4";
const STEPS = "ANNOTATOR-STEPS-5be2";
const OUTPUT = "ARC-TEST-OUTPUT-77aa";
let root;
before(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "tex-"))); });
after(() => rmSync(root, { recursive: true, force: true }));

const gaiaRows = () => [
  { id: "g1", question: "Who?", level: 1, file_name: "", path: "", gold: GOLD, "Annotator Metadata": { Steps: STEPS }, "Final answer": GOLD },
  { id: "g2", question: "What?", level: 2, file_name: "a.txt", path: "", gold: "x" + GOLD, "Annotator Metadata": { Steps: STEPS } },
];

test("EXTRACT-GAIA-NO-ANSWER: the staged file keeps only the adapter's visible fields and no gold, annotator step or final answer", () => {
  const out = extractGaiaTasks(Buffer.from(JSON.stringify(gaiaRows())));
  assert.equal(out.ok, true, JSON.stringify(out));
  const text = out.bytes.toString("utf8");
  for (const secret of [GOLD, STEPS, "Annotator", "Final answer", "gold"]) assert.equal(text.includes(secret), false, secret);
  const rows = JSON.parse(text);
  assert.deepEqual(rows.map((r) => r.id), ["g1", "g2"]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["file_name", "id", "level", "path", "question"]);
  assert.equal(REFERENCE_FIELDS.gaia.includes("_gold"), true, "the gold field this extractor drops is the one the grader's REFERENCE_FIELDS names");
});

test("EXTRACT-GAIA-VISIBLE-EQUALS-ADAPTER: what the staged file gives the agent equals what the gaia adapter's load() gives it (minus _gold)", async () => {
  const dir = join(root, "gaia"); mkdirSync(dir);
  const original = join(dir, "tasks.json"); writeFileSync(original, JSON.stringify(gaiaRows()));
  const staged = join(dir, "staged.json"); writeFileSync(staged, extractGaiaTasks(readFileSync(original)).bytes);
  const load = async (file) => {
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", `const a = await import(${JSON.stringify(new URL("../runtime/gaia-adapter.mjs", import.meta.url).href)}); process.stdout.write(JSON.stringify(a.load().map(({ _gold, ...visible }) => visible)));`], { env: { ...process.env, OMEGA_GAIA_TASKS_FILE: file }, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  assert.deepEqual(await load(staged), await load(original));
});

const csv = (rows) => rows.map((r) => r.map((c) => '"' + String(c).replaceAll('"', '""') + '"').join(",")).join("\n") + "\n";
test("EXTRACT-FINANCE-NO-EXPECTED: the staged CSV keeps Question and Question Type (multi-line quoted cells intact) and no rubric content", () => {
  const rubric = JSON.stringify([{ criteria: "Revenue was $12.5 billion " + GOLD }]);
  const source = csv([["Question", "Question Type", "Rubric"], ["What was\nrevenue, in 2023?", "Quantitative", rubric], ["Second \"quoted\" question", "Qualitative", rubric]]);
  const out = extractFinanceTasks(Buffer.from(source));
  assert.equal(out.ok, true, JSON.stringify(out));
  const text = out.bytes.toString("utf8");
  assert.equal(text.includes(GOLD), false);
  assert.equal(text.includes("12.5"), false);
  assert.equal(text.includes("criteria"), false);
  assert.match(text, /^"?Question"?,"?Question Type"?,"?Rubric"?\n/);
  assert.ok(text.includes("What was\nrevenue, in 2023?"));
  assert.ok(text.includes('Second ""quoted"" question'));
  assert.deepEqual(REFERENCE_FIELDS.finance, ["_gold", "_rubric"]);
});

test("EXTRACT-ARC-NO-TEST-OUTPUT: a staged ARC task file keeps train pairs and test inputs, and no test output", () => {
  const task = { train: [{ input: [[1]], output: [[2]] }], test: [{ input: [[3]], output: [[OUTPUT]] }] };
  const out = extractArcTask(Buffer.from(JSON.stringify(task)));
  assert.equal(out.ok, true, JSON.stringify(out));
  const staged = JSON.parse(out.bytes.toString("utf8"));
  assert.deepEqual(staged.train, task.train);
  assert.deepEqual(staged.test, [{ input: [[3]] }]);
  assert.equal(out.bytes.toString("utf8").includes(OUTPUT), false);
  assert.deepEqual(REFERENCE_FIELDS.arc, ["test[].output"]);
});

test("EXTRACT-ARC-DIR-COPY: copyReferenceFreeTaskDir runs the ARC extractor in place of copying the file whole", () => {
  const src = join(root, "arc"); mkdirSync(src);
  writeFileSync(join(src, "abc12345.json"), JSON.stringify({ train: [{ input: [[1]], output: [[2]] }], test: [{ input: [[3]], output: [[OUTPUT]] }] }));
  const dest = join(root, "arc-copy");
  const result = copyReferenceFreeTaskDir({ source: src, dest, trees: [] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.copied, ["abc12345.json"]);
  const staged = readFileSync(join(dest, "abc12345.json"), "utf8");
  assert.equal(staged.includes(OUTPUT), false);
  assert.deepEqual(JSON.parse(staged).test, [{ input: [[3]] }]);
});

test("EXTRACT-UNKNOWN-FORMAT-HELD: a tasks file the extractor cannot parse is refused, and the lane request leaves it unstaged", () => {
  assert.equal(extractGaiaTasks(Buffer.from("not json")).ok, false);
  assert.equal(extractGaiaTasks(Buffer.from(JSON.stringify({ not: "an array" }))).ok, false);
  assert.equal(extractFinanceTasks(Buffer.from("just one column\nvalue\n")).ok, false);
  assert.equal(extractArcTask(Buffer.from(JSON.stringify({ questions: [] }))).ok, false);
  const bad = join(root, "bad-gaia.json"); writeFileSync(bad, "not json");
  const request = candidateLaneRequest({ runnerScript: join(root, "r.mjs"), cwd: root, env: { OMEGA_GAIA_TASKS_FILE: bad }, repoRoot: root, laneRoot: root });
  assert.deepEqual(request.unstaged, ["OMEGA_GAIA_TASKS_FILE"]);
  assert.deepEqual(request.taskFiles ?? {}, {});
});

test("REQUEST-STAGES-KNOWN-TASK-FILES: a valid GAIA or finance tasks file is staged through its extractor; the finance official-results file never is", () => {
  const gaia = join(root, "ok-gaia.json"); writeFileSync(gaia, JSON.stringify(gaiaRows()));
  const fin = join(root, "ok-fin.csv"); writeFileSync(fin, csv([["Question", "Question Type", "Rubric"], ["q", "t", "[]"]]));
  const official = join(root, "official.json"); writeFileSync(official, "{}");
  const request = candidateLaneRequest({ runnerScript: join(root, "r.mjs"), cwd: root, env: { OMEGA_GAIA_TASKS_FILE: gaia, OMEGA_FINANCE_TASKS_FILE: fin, OMEGA_FINANCE_VALS_RESULTS: official }, repoRoot: root, laneRoot: root });
  assert.deepEqual(request.taskFiles, { OMEGA_FINANCE_TASKS_FILE: { path: fin, format: "finance" }, OMEGA_GAIA_TASKS_FILE: { path: gaia, format: "gaia" } });
  assert.deepEqual(request.unstaged, ["OMEGA_FINANCE_VALS_RESULTS"]);
});

test("EXTRACT-FINANCE-CRLF: a CRLF CSV with quoted multi-line cells extracts the same questions", () => {
  const source = '"Question","Question Type","Rubric"\r\n"Line one\r\nline two?","Quantitative","[{""criteria"": ""' + GOLD + '""}]"\r\n';
  const out = extractFinanceTasks(Buffer.from(source));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.rows, 1);
  assert.equal(out.bytes.toString("utf8").includes(GOLD), false);
  assert.ok(out.bytes.toString("utf8").includes("Line one\r\nline two?"));
});
