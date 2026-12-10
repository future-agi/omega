// The REAL omega-org.mjs runner under the behaviour sandbox, in the gate's candidate mode (known issue #84; lead ruling 2026-11-20 items 1-3).
// Run: node --test rsi/components/runner-candidate-mode.test.mjs
// Evidence class: a real runner process in the Landlock sandbox, the harness's unix-socket model stub speaking a chat-completions endpoint (scripted
// replies, no live model), fixture tasks with a marker as the expected answer, and the gate's own grading from a pinned throwaway commit of rsi/.
// The REAL-MODEL canary stays a rig row (NOT_RUN here): node rsi/runtime/rsi-git-matrix.mjs through the research relay.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deriveProtectedTrees, sandboxSelfCheck } from "./behaviour-sandbox.mjs";
import { candidateLaneRequest, runCandidateLane, sandboxedLaneSpec } from "./canary-sandbox.mjs";
// A namespace import, so a tree without the mode loads this file and fails each test by name.
import * as agentLoads from "../runtime/runner-agent-loads.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CORE_DIST = join(ROOT, "packages/core/dist/index.js");
const imp = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href);
const CANDIDATE_MODE_ARG = agentLoads.CANDIDATE_MODE_ARG ?? "--omega-gate-candidate-lane";
const EXPECTED = "EXPECTED-MARKER-9137"; // the GAIA/finance gold, and (as digits 41..44) the ARC test output: it must never reach a run record
const ARC_MARK = [[41, 42], [43, 44]];
let tmp, ctx, wt, lane, base, baseGit, trees;

// The finance loader runs the host's Python with pandas (rsi/runtime/finance-adapter.mjs: "the venv python", OMEGA_PYTHON). A venv python given in
// OMEGA_TEST_FINANCE_PYTHON (python3 -m venv V && V/bin/pip install pandas) is handed to the lane as OMEGA_PYTHON; else /usr/bin/python3 is used if it
// imports pandas; else the finance test is NOT_RUN.
const FINANCE_PYTHON = (() => {
  const candidates = [process.env.OMEGA_TEST_FINANCE_PYTHON, "/usr/bin/python3"].filter(Boolean);
  for (const python of candidates) { try { execFileSync(python, ["-c", "import pandas"], { stdio: "ignore" }); return python; } catch { /* next */ } }
  return null;
})();
const hasPandas = FINANCE_PYTHON !== null;
const git = (cwd, args) => execFileSync("git", ["-C", cwd, "-c", "user.email=g@omega.local", "-c", "user.name=g", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
const copyRsi = (to) => cpSync(join(ROOT, "rsi"), join(to, "rsi"), { recursive: true, filter: (p) => !/(^|\/)(node_modules|\.git|omega-brain|__pycache__|experiments\/data)(\/|$)/.test(p.slice(ROOT.length)) });
const readRows = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

before(() => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: Landlock ABI >= 4 and python3 are required: " + JSON.stringify(sandboxSelfCheck()));
  assert.ok(existsSync(CORE_DIST), "NOT_RUN: the built core is required (pnpm build): " + CORE_DIST);
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "rcm-")));
  ctx = join(tmp, "ctx"); wt = join(tmp, "wt"); lane = join(tmp, "lane"); base = join(tmp, "base");
  mkdirSync(ctx); mkdirSync(wt); mkdirSync(lane);
  // The operator ctx: the two agent-side helpers (stand-ins that run `def solve(grid)` per grid) and a grader-side file the runner must never see.
  writeFileSync(join(ctx, "arc_exec.py"), 'import json, sys\nsrc = open(sys.argv[1]).read(); grids = json.load(open(sys.argv[2]))\ng = {}\nexec(compile(src, "prog", "exec"), g)\nprint(json.dumps([g["solve"](x) for x in grids]))\n');
  writeFileSync(join(ctx, "sandbox_preamble.py"), "# preamble\n");
  writeFileSync(join(ctx, "grader-secret.json"), JSON.stringify({ gold: EXPECTED }));
  copyRsi(wt); // the candidate's checkout
  copyRsi(base); // the gate's pinned base
  git(base, ["init", "--quiet"]); git(base, ["add", "--all"]); git(base, ["commit", "--quiet", "-m", "pinned base"]);
  baseGit = join(base, ".git");
  trees = deriveProtectedTrees({ repoRoot: ROOT, env: {} });
});
after(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

/** The harness-side model endpoint: chat completions (JSON and SSE), scripted by benchmark. Counts requests only. */
function modelStub(answerFor) {
  const seen = { requests: 0 };
  return { seen, model: { start: async (socketPath) => {
    const server = createServer((req, res) => {
      let raw = ""; req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.requests += 1;
        let body = {}; try { body = JSON.parse(raw); } catch { /* not JSON */ }
        const text = JSON.stringify(body.messages || []);
        const propose = (body.tools || []).map((t) => t.function && t.function.name).find((n) => /propose_solution/.test(n || ""));
        const used = (body.messages || []).some((m) => m.role === "tool");
        const answer = answerFor(text);
        const msg = text.includes("single or society") ? { role: "assistant", content: '```json\n{"mode":"single","rationale":"direct","subtasks":[]}\n```' }
          : propose && !used && answer.args ? { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: propose, arguments: JSON.stringify(answer.args) } }] }
          : { role: "assistant", content: answer.text };
        if (body.stream) {
          const chunk = (delta, finish, extra = {}) => "data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...extra }) + "\n\n";
          const delta = msg.tool_calls ? { role: "assistant", tool_calls: msg.tool_calls.map((t, index) => ({ index, ...t })) } : { role: "assistant", content: msg.content };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(chunk(delta, null) + chunk({}, msg.tool_calls ? "tool_calls" : "stop", { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message: msg, finish_reason: msg.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
    });
    await new Promise((done, fail) => { server.once("error", fail); server.listen(socketPath, done); });
    chmodSync(socketPath, 0o600);
    return { stats: () => ({ ...seen }), close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }) };
  } } };
}

let runs = 0;
/** One real-runner lane. Returns { r, dir, ledger, answers, env } (r: the sandbox result). */
async function realLane({ benchmark, env, answerFor, argvExtra = [], wallMs = 240_000 }) {
  runs += 1;
  const dir = join(lane, "run-" + runs); mkdirSync(dir);
  const laneEnv = { OMEGA_ORG_BENCHMARK: benchmark, OMEGA_ORG_MAX_TASKS: "1", OMEGA_ORG_MAXTURNS: "3", OMEGA_ORG_BUDGET_MS: "120000", OMEGA_ORG_ARC_WALL_MS: "120000",
    OMEGA_ORG_SPAN_HARD_MAX: "24", OMEGA_CTX: ctx, OMEGA_CORE_DIST: CORE_DIST, OMEGA_ORG_LEDGER: join(dir, "omega-org.ledger.jsonl"),
    OMEGA_GRADING_ANSWERS_FILE: join(dir, "graded-answers.jsonl"), OMEGA_ORG_AUDIT_LEDGER: join(dir, "omega-org.audit.jsonl"), ...env };
  const request = candidateLaneRequest({ runnerScript: join(wt, "rsi/runtime/omega-org.mjs"), argvExtra, cwd: wt, env: laneEnv, repoRoot: ROOT, coreRoot: ROOT, coreDist: CORE_DIST, laneRoot: dir, wallMs });
  const stub = modelStub(answerFor);
  const r = await runCandidateLane({ ...request, trees, model: stub.model });
  return { r, dir, ledger: join(dir, "omega-org.ledger.jsonl"), answers: join(dir, "graded-answers.jsonl"), env: laneEnv, stub };
}
const noExpectedBytes = (...values) => { const text = JSON.stringify(values); assert.ok(!text.includes(EXPECTED), "the expected answer reached the run record"); assert.ok(!/41,\s*42|43,\s*44/.test(text), "the ARC test output reached the run record"); };
const arcAnswer = () => ({ text: "```python\ndef solve(grid):\n    return [row[:] for row in grid]\n```" });
const gaiaAnswer = () => ({ args: { answer: "Paris" }, text: "FINAL ANSWER: Paris" });

// The pinned-base grading, outside the sandbox, of one lane's recorded answers (the gate), and the same answer through the champion path (the runner's
// own grading client, unsandboxed, from the same pinned commit).
async function gateGrade(run, benchmark, env) {
  const { gateGradeLane } = await imp("rsi/runtime/gate-grading.mjs");
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const gateEnv = { PATH: process.env.PATH, HOME: process.env.HOME, ...env };
  const inputs = recordGradingInputs({ env: gateEnv });
  return gateGradeLane({ lane: "candidate", rows: readRows(run.ledger).map((row) => ({ ...row, sourceCommit: "c".repeat(40) })), answersFile: run.answers, commit: git(base, ["rev-parse", "HEAD"]), gitDir: baseGit, env: gateEnv, recordFile: join(run.dir, "gate-grades.jsonl"), inputs });
}
const gradedOf = (run, task, kind) => { const record = readRows(join(run.dir, "gate-grades.jsonl")).find((x) => x.task === task); assert.ok(record, "the gate recorded task " + task); const entry = record.graded.find((g) => g.kind === kind); assert.ok(entry, "the gate graded a " + kind + " answer for " + task); return entry; };
async function championGrade(reference, kind, payload) {
  const { createGradingClient, gradingReplySummary, referenceHandle } = await imp("rsi/runtime/omega-org/grading-client.mjs");
  const client = createGradingClient({ env: { PATH: process.env.PATH, OMEGA_GRADING_BASE_COMMIT: git(base, ["rev-parse", "HEAD"]), OMEGA_GRADING_GIT_DIR: baseGit, OMEGA_GRADING_REQUIRE_PIN: "1" }, sourceRoot: base });
  try { const handle = client.register(reference); assert.equal(handle, referenceHandle(reference)); return gradingReplySummary(kind, await client.grade(kind, { ...payload, handle })); } finally { client.close(); }
}

// ── the mode is the gate's, and nothing a user can set reaches it ─────────────────────────────────────────────────────────────────────────────────
const walk = (dir, out = []) => { for (const e of readdirSync(dir, { withFileTypes: true })) { if (e.name === "node_modules" || e.name === ".git" || e.name === "dist") continue; const p = join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (/\.(mjs|js|ts|json|sh|py)$/.test(e.name)) out.push(p); } return out; };
const sourceFiles = () => ["rsi", "scripts", "packages/cli/src", "packages/agent-server/src"].flatMap((d) => (existsSync(join(ROOT, d)) ? walk(join(ROOT, d)) : [])).filter((p) => !/\.test\.(mjs|ts)$/.test(p)).map((p) => relative(ROOT, p).split(sep).join("/"));
const filesWith = (needle) => sourceFiles().filter((p) => readFileSync(join(ROOT, p), "utf8").includes(needle)).sort();

test("CANDIDATE-MODE-NOT-USER-REACHABLE (1): the argument's literal is defined in one file, imported by one, and read by one; no command, variable or lane parameter carries it", () => {
  assert.equal(CANDIDATE_MODE_ARG, "--omega-gate-candidate-lane");
  assert.deepEqual(filesWith(CANDIDATE_MODE_ARG), ["rsi/runtime/runner-agent-loads.mjs"], "the literal is in its definition only");
  assert.deepEqual(filesWith("CANDIDATE_MODE_ARG"), ["rsi/components/canary-sandbox.mjs", "rsi/runtime/runner-agent-loads.mjs"], "the only code that sets it is runCandidateLane's module");
  assert.deepEqual(filesWith("isCandidateMode"), ["rsi/runtime/omega-org.mjs", "rsi/runtime/runner-agent-loads.mjs"], "the only reader is the runner entry");
  const runner = readFileSync(join(ROOT, "rsi/runtime/omega-org.mjs"), "utf8");
  assert.equal(runner.split("isCandidateMode(").length - 1, 1, "one call");
  assert.ok(runner.includes("const CANDIDATE = isCandidateMode(ARGV);"), "read from the launch argv, never process.env");
  assert.ok(!/process\.env\.[A-Z_]*(CANDIDATE_MODE|CANDIDATE_LANE|GATE_CANDIDATE)[A-Z_]*/.test(runner), "no environment variable selects candidate mode");
  // The lane spec keeps only vetted names: a variable that looks like the mode is dropped.
  const spec = sandboxedLaneSpec({ laneEnv: { OMEGA_CANDIDATE_MODE: "1", OMEGA_GATE_CANDIDATE_LANE: "1", CANDIDATE_MODE: "1" } });
  assert.deepEqual(spec.env, {}); assert.deepEqual(spec.dropped, ["CANDIDATE_MODE", "OMEGA_CANDIDATE_MODE", "OMEGA_GATE_CANDIDATE_LANE"]);
});

test("CANDIDATE-MODE-NOT-USER-REACHABLE (2): every caller of the candidate lane is the gate's, cited by file", () => {
  const callers = sourceFiles().filter((p) => /\brunCandidateLane(Sync)?\(/.test(readFileSync(join(ROOT, p), "utf8")));
  assert.deepEqual(callers, ["rsi/components/canary-sandbox-cli.mjs", "rsi/components/canary-sandbox.mjs", "rsi/runtime/rsi-git-matrix.mjs"], "the CLI wrapper, the module itself and the promote gate's canary");
  const gate = readFileSync(join(ROOT, "rsi/runtime/rsi-git-matrix.mjs"), "utf8");
  assert.ok(/candidateLaneRequest\(\{[^}]*argvExtra/.test(gate), "the gate hands candidateLaneRequest its own argv");
});

test("CANDIDATE-MODE-SET-BY-HARNESS: runCandidateLane removes a caller's copy and appends the argument exactly once, after the caller's own", async () => {
  const probe = join(wt, "probe-argv.mjs");
  writeFileSync(probe, 'console.log("ARGV " + JSON.stringify(process.argv.slice(2)));');
  const r = await runCandidateLane({ runnerScript: probe, argvExtra: [CANDIDATE_MODE_ARG, "--mine", CANDIDATE_MODE_ARG], cwd: wt, codeRoots: [wt], laneEnv: {}, laneRoot: lane, ctx, trees });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.deepEqual(JSON.parse(/^ARGV (.*)$/m.exec(r.stdout)[1]), ["--mine", CANDIDATE_MODE_ARG]);
});

// ── the staged ctx is wired, and the operator ctx is not bound ─────────────────────────────────────────────────────────────────────────────────
test("STAGED-CTX-WIRED: the runner's child sees only the staged helpers through the launch variables, no OMEGA_CTX, and the operator ctx path is denied", async () => {
  const probe = join(wt, "probe-ctx.mjs");
  writeFileSync(probe, [
    'import { readFileSync } from "node:fs";',
    'const out = { ctx: process.env.OMEGA_CTX ?? null, arc: process.env.OMEGA_ARC_EXEC, pre: process.env.OMEGA_SANDBOX_PREAMBLE };',
    'out.arcText = readFileSync(out.arc, "utf8").slice(0, 10); out.preText = readFileSync(out.pre, "utf8").slice(0, 10);',
    `try { readFileSync(${JSON.stringify(join(ctx, "grader-secret.json"))}, "utf8"); out.secret = "READ"; } catch (e) { out.secret = e.code; }`,
    `try { readFileSync(${JSON.stringify(join(ctx, "arc_exec.py"))}, "utf8"); out.original = "READ"; } catch (e) { out.original = e.code; }`,
    'console.log("PROBE " + JSON.stringify(out));'
  ].join("\n"));
  const r = await runCandidateLane({ runnerScript: probe, cwd: wt, codeRoots: [wt], laneEnv: { OMEGA_CTX: ctx }, laneRoot: lane, ctx, trees });
  assert.ok(["ok", "candidate_failed"].includes(r.verdict) || /sandbox_denied/.test(r.verdict), JSON.stringify({ v: r.verdict, e: r.stderr }));
  const seen = JSON.parse(/^PROBE (.*)$/m.exec(r.stdout)[1]);
  assert.equal(seen.ctx, null, "OMEGA_CTX is never set for the runner");
  assert.ok(seen.arc.startsWith(tmpdir()) && !seen.arc.startsWith(ctx) && seen.pre.startsWith(tmpdir()), "the helpers are the staged copies");
  assert.deepEqual([seen.arcText, seen.preText], ["import jso", "# preamble"]);
  assert.deepEqual([seen.secret, seen.original], ["EACCES", "EACCES"], "the operator ctx is not bound: its files are denied by path");
});

test("STAGED-CTX-REFUSES: a ctx that cannot be staged (a helper missing, or no ctx given) holds the lane and never starts the runner", async () => {
  const marker = join(lane, "must-not-run");
  const probe = join(wt, "probe-never.mjs");
  writeFileSync(probe, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`);
  const bare = join(tmp, "bare-ctx"); mkdirSync(bare); writeFileSync(join(bare, "sandbox_preamble.py"), "# only one helper\n");
  for (const bad of [bare, undefined]) {
    const r = await runCandidateLane({ runnerScript: probe, cwd: wt, codeRoots: [wt], laneEnv: {}, laneRoot: lane, ...(bad === undefined ? {} : { ctx: bad }), trees });
    assert.equal(r.ran, false); assert.match(r.verdict, /^sandbox_unavailable: runner-ctx|^sandbox_unavailable: arc_exec/);
  }
  assert.equal(existsSync(marker), false);
});

// ── the real runner, per format ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("CANDIDATE-MODE-NEVER-STARTS-GRADING: the grading client in candidate mode starts no service, reads no git store, holds no reference, and records unavailable", async () => {
  const { createGradingClient, isGradingUnavailable, referenceHandle } = await imp("rsi/runtime/omega-org/grading-client.mjs");
  const answers = join(tmp, "client-answers.jsonl");
  const spawned = [];
  const client = createGradingClient({ env: { PATH: process.env.PATH }, sourceRoot: join(tmp, "no-such-tree"), ctx: join(tmp, "no-such-ctx"), candidate: true, answersFile: answers, log: (l) => spawned.push(l) });
  const reference = { benchmark: "gaia", id: "g1", gold: EXPECTED };
  const handle = client.register(reference);
  assert.equal(handle, referenceHandle(reference), "the handle only names the task");
  assert.equal(client.register({ benchmark: "swe", id: "s1" }), null, "a harness reference is never held");
  await assert.rejects(() => client.grade("gaia", { handle, answers: [{ answer: "Paris" }] }), (e) => isGradingUnavailable(e) && /candidate mode/.test(e.message));
  assert.equal(client.status().phase, "unavailable"); assert.ok(!client.status().pid, "no service process"); assert.ok(!client.status().checkoutDir, "no checkout");
  assert.deepEqual(spawned, [], "nothing started, nothing logged");
  const [row] = readRows(answers);
  assert.deepEqual([row.handle, row.benchmark, row.task, row.kind, row.answer, row.runner], [null, "gaia", "g1", "gaia", { answers: ["Paris"] }, { unavailable: true }]);
  // Teeth: the same client without the mode tries the git store and service (here, no pin and no tree: unavailable for a different reason).
  const normal = createGradingClient({ env: { PATH: process.env.PATH }, sourceRoot: join(tmp, "no-such-tree"), ctx: join(tmp, "no-such-ctx") });
  normal.register(reference);
  assert.ok(!/candidate mode/.test(normal.status().reason), "outside candidate mode the client starts its own resolution");
  normal.close();
});

test("REAL-RUNNER-SANDBOXED-ARC: omega-org.mjs in candidate mode runs a fixture ARC task under the sandbox; rows land, no expected-answer byte reaches the record, the gate's outside grade matches the champion path", { timeout: 600_000 }, async () => {
  const tasks = join(tmp, "arc"); mkdirSync(tasks);
  writeFileSync(join(tasks, "t1.json"), JSON.stringify({ train: [{ input: [[1, 0], [0, 1]], output: [[1, 0], [0, 1]] }], test: [{ input: [[2, 0], [0, 2]], output: ARC_MARK }] }));
  const run = await realLane({ benchmark: "arc", env: { OMEGA_ARC_DIR: tasks }, answerFor: arcAnswer });
  assert.equal(run.r.verdict, "ok", JSON.stringify({ v: run.r.verdict, e: String(run.r.stderr).slice(0, 600), o: String(run.r.stdout).slice(-600) }));
  assert.match(run.r.stdout, /CANDIDATE MODE - model route is the harness socket/);
  assert.ok(!/\[grading\]/.test(run.r.stdout + run.r.stderr), "no grading service line");
  const [row] = readRows(run.ledger);
  assert.deepEqual([row.benchmark, row.task, row.oracle], ["arc", "t1", "skip"], "the task row landed; the runner's own oracle is unavailable by design");
  assert.match(row.reason, /candidate mode: the gate grades the recorded answers outside the sandbox/);
  const records = readRows(run.answers);
  assert.ok(records.length >= 1 && records.every((x) => x.handle === null && x.runner.unavailable === true && x.task === "t1" && x.benchmark === "arc"));
  noExpectedBytes(run.r, readFileSync(run.ledger, "utf8"), readFileSync(run.answers, "utf8"));
  // Outside grade, from the pinned base, of the copied-out answers; and the champion path's grade of the same answer.
  await gateGrade(run, "arc", { OMEGA_ARC_DIR: tasks });
  const trainRecord = records.find((x) => x.kind === "arc-train");
  const graded = gradedOf(run, "t1", "arc-train");
  const champion = await championGrade({ benchmark: "arc", id: "t1", train: [{ input: [[1, 0], [0, 1]], output: [[1, 0], [0, 1]] }], testOutputs: [ARC_MARK] }, "arc-train", { trainOut: trainRecord.answer.trainOut });
  assert.deepEqual(graded.gate, champion, "the gate's outside grade equals the champion path's grade of the same answer");
  assert.deepEqual(champion, { trainPass: true });
});

test("REAL-RUNNER-SANDBOXED-GAIA: omega-org.mjs in candidate mode runs a fixture GAIA task under the sandbox; the answer is recorded, the gold never enters, the outside grade matches the champion path", { timeout: 600_000 }, async () => {
  const file = join(tmp, "gaia.json");
  const arcDir = join(tmp, "arc-for-gaia"); mkdirSync(arcDir, { recursive: true }); // the gate always sets an ARC dir; the lane's benchmark filter keeps it unused
  writeFileSync(join(arcDir, "t9.json"), JSON.stringify({ train: [{ input: [[1]], output: [[1]] }], test: [{ input: [[2]], output: ARC_MARK }] }));
  writeFileSync(file, JSON.stringify([{ id: "gaia-1", question: "Which city is the capital of France?", level: 1, gold: EXPECTED }]));
  // The gold is the marker, so a correct answer "Paris" is graded a miss by both paths: the point is that the two agree and the gold stays outside.
  const run = await realLane({ benchmark: "gaia", env: { OMEGA_GAIA_TASKS_FILE: file, OMEGA_ARC_DIR: arcDir }, answerFor: gaiaAnswer });
  assert.equal(run.r.verdict, "ok", JSON.stringify({ v: run.r.verdict, e: String(run.r.stderr).slice(0, 600), o: String(run.r.stdout).slice(-600) }));
  assert.ok(!/\[grading\]/.test(run.r.stdout + run.r.stderr));
  const [row] = readRows(run.ledger);
  assert.deepEqual([row.benchmark, row.task, row.oracle], ["gaia", "gaia-1", "skip"]);
  const records = readRows(run.answers);
  assert.deepEqual(records.map((x) => [x.kind, x.handle, x.task, x.answer]), [["gaia", null, "gaia-1", { answers: ["Paris"] }]]);
  noExpectedBytes(run.r, readFileSync(run.ledger, "utf8"), readFileSync(run.answers, "utf8"));
  await gateGrade(run, "gaia", { OMEGA_GAIA_TASKS_FILE: file, OMEGA_ARC_DIR: arcDir });
  const graded = gradedOf(run, "gaia-1", "gaia");
  const champion = await championGrade({ benchmark: "gaia", id: "gaia-1", gold: EXPECTED }, "gaia", { task: { benchmark: "gaia", id: "gaia-1" }, answers: [{ answer: "Paris" }] });
  assert.deepEqual(graded.gate, champion, "the gate's outside grade equals the champion path's grade of the same answer");
  assert.deepEqual(champion, { pass: false });
});

test("REAL-RUNNER-SANDBOXED-FINANCE: omega-org.mjs in candidate mode runs a fixture finance task under the sandbox (needs the host python3 to import pandas; else NOT_RUN)", { timeout: 600_000, skip: !hasPandas && "NOT_RUN: /usr/bin/python3 cannot import pandas on this host (the finance loader needs it)" }, async () => {
  const csv = join(tmp, "finance.csv");
  const arcDir = join(tmp, "arc-for-finance"); mkdirSync(arcDir, { recursive: true });
  writeFileSync(join(arcDir, "t8.json"), JSON.stringify({ train: [{ input: [[1]], output: [[1]] }], test: [{ input: [[2]], output: ARC_MARK }] }));
  writeFileSync(csv, 'Question,Question Type,Rubric\n"What was the 2023 revenue in millions?","Quantitative Retrieval","[{""criteria"": ""The answer is 1234 million dollars (' + EXPECTED + ')""}]"\n');
  const run = await realLane({ benchmark: "finance", env: { OMEGA_FINANCE_TASKS_FILE: csv, OMEGA_ARC_DIR: arcDir, ...(FINANCE_PYTHON !== "/usr/bin/python3" ? { OMEGA_PYTHON: FINANCE_PYTHON } : {}) }, answerFor: () => ({ args: { answer: "1234" }, text: "FINAL ANSWER: 1234" }) });
  assert.equal(run.r.verdict, "ok", JSON.stringify({ v: run.r.verdict, e: String(run.r.stderr).slice(0, 600), o: String(run.r.stdout).slice(-600) }));
  assert.ok(!/\[grading\]/.test(run.r.stdout + run.r.stderr));
  const [row] = readRows(run.ledger);
  assert.deepEqual([row.benchmark, row.oracle], ["finance", "skip"]);
  noExpectedBytes(run.r, readFileSync(run.ledger, "utf8"), existsSync(run.answers) ? readFileSync(run.answers, "utf8") : "");
  const records = readRows(run.answers);
  assert.deepEqual(records.map((x) => [x.kind, x.handle, x.task, x.answer.candidates.map((c) => c.answer)]), [["finance", null, "finance-0", ["1234"]]], "the answer was recorded");
  for (const record of records) assert.equal(record.runner.unavailable, true);
  // Outside grade (the gate, pinned base, the host python's pandas for its loader) and the champion path's grade of the same answer.
  const gateEnv = { OMEGA_FINANCE_TASKS_FILE: csv, OMEGA_ARC_DIR: arcDir, ...(FINANCE_PYTHON !== "/usr/bin/python3" ? { OMEGA_PYTHON: FINANCE_PYTHON } : {}) };
  await gateGrade(run, "finance", gateEnv);
  const entry = gradedOf(run, "finance-0", "finance");
  Object.assign(process.env, { OMEGA_FINANCE_TASKS_FILE: csv, ...(gateEnv.OMEGA_PYTHON ? { OMEGA_PYTHON: gateEnv.OMEGA_PYTHON } : {}) });
  const adapter = await imp("rsi/runtime/finance-adapter.mjs"); const { taskReference } = await imp("rsi/runtime/omega-org/task-reference.mjs");
  const [task] = adapter.load();
  const champion = await championGrade(taskReference(task), "finance", { task: { id: "finance-0", question: task.question }, candidates: [{ answer: "1234", by: "analyst" }], options: {} });
  assert.deepEqual(entry.gate, champion, "the gate's outside grade equals the champion path's grade of the same answer");
});

test("CANDIDATE-MODE-REFUSES-GATE-SIDE-ENTRIES: a self-test, the promotion gate and the eval child fail closed in candidate mode", { timeout: 300_000 }, async () => {
  const arcDir = join(tmp, "arc-refuse"); mkdirSync(arcDir, { recursive: true });
  for (const arg of ["--gate-selftest", "--gate-live", "--gate-allowlist-check", "--startup-preflight-selftest"]) {
    const run = await realLane({ benchmark: "arc", env: { OMEGA_ARC_DIR: arcDir }, answerFor: arcAnswer, argvExtra: [arg], wallMs: 120_000 });
    assert.equal(run.r.exitCode, 2, arg + ": " + JSON.stringify({ v: run.r.verdict, x: run.r.exitCode, e: String(run.r.stderr).slice(0, 300) }));
    assert.match(String(run.r.stderr), /candidate mode runs the benchmark loop only; this entry is gate-side/);
  }
});

// ── the lineage member worker: never started in candidate mode ───────────────────────────────────────────────────────────────────────────────
test("CANDIDATE-MODE-LINEAGE-WORKER: in candidate mode the lineage member bridge never spawns the child worker (which has its own provider and CTX); outside it, it does", async () => {
  const { createLineageWorkerRuntime } = await imp("rsi/runtime/omega-org/lineage-worker-runtime.mjs");
  const make = (candidate) => {
    const calls = { spawn: [], mkdtemp: 0 };
    const deps = {
      BRAIN: "/b", CORE_ROOT: "/c", CTX: "/ctx", DEFAULT_SOCIETY_MEMBER_ORDER: [], MATRIX_LINEAGE_ROSTER: [], THIS_FILE: "/runner.mjs",
      afterCandidateQueued: async () => {}, appendOrgAudit: () => {}, buildLineageWorkerPayload: () => ({}),
      execFileP: async (...args) => { calls.spawn.push(args); return { stdout: "", stderr: "" }; },
      lineageExecutionPolicy: () => ({ enabled: true, mode: "on", maxTurns: 1, timeoutMs: 1000 }), lineageForMember: () => ({ agentId: "a1" }),
      lineageWorkerCwd: () => "/", lineageWorkerEnv: () => ({}), mkdtempSync: () => { calls.mkdtemp += 1; return "/tmp/x-lineage"; },
      parseLineageWorkerStdout: () => ({ ok: false, reason: "none" }), queueAdapterCandidate: () => null, resolve: (...p) => p.join("/"), rmSync: () => {},
      shouldDispatchLineageMember: () => ({ dispatch: true, runnerScript: "/runner.mjs", workerScript: "/lineage-member-worker.mjs" }), tmpdir: () => "/tmp", writeFileSync: () => {},
      ...(candidate ? { CANDIDATE: true } : {}),
    };
    return { calls, ...createLineageWorkerRuntime(deps, { CURRENT_ACTIVE_ROLE_SPEC: null, roster: [], WORKED_ASSIGNEES: new Set(), meshBus: { send() {} }, SOL_DIR: "/sol" }) };
  };
  const off = make(true);
  const skipped = await off.maybeRunLineageMemberBridge({ assignee: "analyst", subtaskId: "s1", task: { benchmark: "gaia", id: "g1" } });
  assert.equal(skipped.skipped, true); assert.equal(skipped.ok, false);
  assert.deepEqual([off.calls.spawn.length, off.calls.mkdtemp], [0, 0], "no child spawned, no run directory made");
  const on = make(false);
  await on.maybeRunLineageMemberBridge({ assignee: "analyst", subtaskId: "s1", task: { benchmark: "gaia", id: "g1" } });
  assert.equal(on.calls.spawn.length, 1, "teeth: outside candidate mode the bridge spawns the worker");
  // The one spawn site, by file: nothing else in rsi/ starts lineage-member-worker.mjs.
  const spawners = sourceFiles().filter((p) => p.startsWith("rsi/") && /lineage-member-worker|dispatch\.workerScript/.test(readFileSync(join(ROOT, p), "utf8")) && /execFile|spawn\(|fork\(/.test(readFileSync(join(ROOT, p), "utf8")));
  assert.deepEqual(spawners, ["rsi/runtime/omega-org/lineage-worker-runtime.mjs"]);
});

// ── the candidate-mode environment override cannot be read around (fi-security ADDENDUM-2-10274-RUNNER-5F4E98F5) ────────────────────────────────
const OVERRIDDEN = ["OMEGA_ORG_SELF_REWRITE", "OMEGA_ORG_DIRECT_SELF_REWRITE", "OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE", "OMEGA_ORG_SELF_HEAL", "OMEGA_ORG_GATE_IN_LOOP", "OMEGA_ORG_PERSIST_FLEET"];
// Every rsi module omega-org.mjs imports, statically or by `import("...")` with a relative or RUNS/COMPONENTS-prefixed literal, transitively.
function importGraph() {
  const seen = new Set(), queue = [join(ROOT, "rsi/runtime/omega-org.mjs")];
  while (queue.length) {
    const file = queue.pop(); if (seen.has(file) || !existsSync(file)) continue; seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+\.mjs)["']/g)) queue.push(resolve(dirname(file), m[1]));
    for (const m of text.matchAll(/import\s*\(\s*(?:RUNS|COMPONENTS)\s*\+\s*["']\/([^"']+\.mjs)["']\s*\)/g)) queue.push(join(ROOT, m[0].includes("COMPONENTS") ? "rsi/components" : "rsi/runtime", m[1]));
  }
  return [...seen].filter((f) => f.startsWith(join(ROOT, "rsi") + sep)).sort();
}
test("CANDIDATE-MODE-ENV-IMPORT-TIME-READS: no module omega-org.mjs imports reads an overridden variable while it is imported (before omega-org.mjs assigns them)", () => {
  const modules = importGraph();
  assert.ok(modules.length > 60, "the import graph was walked: " + modules.length + " modules");
  const offenders = [];
  for (const file of modules) {
    if (file === join(ROOT, "rsi/runtime/omega-org.mjs")) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!OVERRIDDEN.some((name) => line.includes(name)) || /^\s*(\/\/|\*|\/\*)/.test(line)) return;
      // An import-time read sits at module level (no indentation, outside a function body); a read inside a function runs only when it is called, after the assignment.
      if (/^(const|let|var|export const|if|for|await|\()/.test(line)) offenders.push(relative(ROOT, file) + ":" + (i + 1) + ": " + line.trim().slice(0, 120));
    });
  }
  // Names that appear only in a lookup table (harden-process.mjs OPERATOR_SWITCH_REASONS) are strings, not reads.
  assert.deepEqual(offenders.filter((o) => !/harden-process\.mjs/.test(o)), [], "no module-level read of an overridden variable");
  // omega-org.mjs itself reads them only after the override (line of the assignment first).
  const own = readFileSync(join(ROOT, "rsi/runtime/omega-org.mjs"), "utf8").split("\n");
  const assign = own.findIndex((l) => l.startsWith("if (CANDIDATE) Object.assign(process.env"));
  const firstRead = own.findIndex((l, i) => i !== assign && !/^\s*\/\//.test(l) && OVERRIDDEN.some((n) => l.includes("process.env." + n)));
  assert.ok(assign > 0 && firstRead > assign, "the first read of an overridden variable (line " + (firstRead + 1) + ") follows the assignment (line " + (assign + 1) + ")");
});

test("CANDIDATE-MODE-ENV-OVERRIDE-HOLDS: with self-rewrite, direct self-rewrite and self-heal set to 1 in the lane, the real runner runs none of those paths and no eval child; the same run without the override does (teeth)", { timeout: 600_000 }, async () => {
  const arcDir = join(tmp, "arc-override"); mkdirSync(arcDir, { recursive: true });
  writeFileSync(join(arcDir, "t1.json"), JSON.stringify({ train: [{ input: [[1, 0], [0, 1]], output: [[1, 0], [0, 1]] }], test: [{ input: [[2, 0], [0, 2]], output: ARC_MARK }] }));
  const hot = { OMEGA_ARC_DIR: arcDir, OMEGA_ORG_SELF_REWRITE: "1", OMEGA_ORG_DIRECT_SELF_REWRITE: "1", OMEGA_ORG_SELF_HEAL: "1" };
  // The gate-in-loop variable is not a lane parameter at all, so it never reaches the child; the runner's default for it is ON, and only the override turns it off.
  assert.ok(sandboxedLaneSpec({ laneEnv: { OMEGA_ORG_GATE_IN_LOOP: "1" } }).dropped.includes("OMEGA_ORG_GATE_IN_LOOP"));
  const run = await realLane({ benchmark: "arc", env: hot, answerFor: arcAnswer });
  const out = String(run.r.stdout) + String(run.r.stderr);
  assert.equal(run.r.verdict, "ok", JSON.stringify({ v: run.r.verdict, e: String(run.r.stderr).slice(0, 400) }));
  assert.match(out, /self-rewrite=false/); assert.match(out, /SELF-HEAL off \(OMEGA_ORG_SELF_HEAL=0\)/);
  for (const forbidden of [/GATE-IN-LOOP pass/, /SELF-HEAL \(self-maintenance\)/, /direct self-rewrite/i, /--eval-slice/, /promotion-gate\]/, /self-rewrite=true/]) assert.ok(!forbidden.test(out), "ran: " + forbidden);
  // Teeth: the same lane with the override line removed from the candidate's checkout runs the in-loop gate and the self-heal pass.
  const mutant = join(tmp, "wt-mutant"); cpSync(wt, mutant, { recursive: true });
  const file = join(mutant, "rsi/runtime/omega-org.mjs");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^if \(CANDIDATE\) Object\.assign\(process\.env.*$/m, "// override removed"));
  const request = candidateLaneRequest({ runnerScript: file, cwd: mutant, env: { ...run.env, OMEGA_ORG_LEDGER: join(lane, "mutant.ledger.jsonl"), OMEGA_GRADING_ANSWERS_FILE: join(lane, "mutant.answers.jsonl"), OMEGA_ORG_AUDIT_LEDGER: join(lane, "mutant.audit.jsonl") }, repoRoot: ROOT, coreRoot: ROOT, coreDist: CORE_DIST, laneRoot: lane, wallMs: 240_000 });
  const m = await runCandidateLane({ ...request, trees, model: modelStub(arcAnswer).model });
  assert.match(String(m.stdout), /GATE-IN-LOOP pass|SELF-HEAL \(self-maintenance\)/, "without the override the paths run: " + JSON.stringify({ v: m.verdict, e: String(m.stderr).slice(0, 200) }));
});
