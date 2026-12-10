/**
 * Unit tests for the PURE parts of surface-pilot.mjs: argv parsing, the campaign-ledger write guard,
 * answer-vs-no-answer classification, grader-ran classification, lane comparability disclosure,
 * per-task duration, the TUI child environment, and the comparison/agreement summary.
 *
 * No live model, no docker, no network, no filesystem writes. Importing the module must not load
 * packages/core/dist or the browser provider — every heavy import in surface-pilot.mjs is dynamic and
 * lives inside a function, which these tests implicitly assert by simply importing it. The one
 * evaluator call below is the REAL bfcl evaluator on a record it rejects before spawning anything.
 */

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { evaluateBfclTask } from "./bfcl-evaluator.mjs";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";
import {
  ARTIFACT_KIND,
  SUPPORTED_SURFACES,
  SURFACE_MAX_TURNS,
  TUI_ENV_ALLOWLIST,
  TUI_ENV_NEVER_INHERIT,
  assertRealCampaignBackend,
  assertSafeOutDir,
  buildTuiChildEnv,
  cellVerdict,
  classifyAnswer,
  classifyOracle,
  gradeAnswer,
  hostExec,
  isMockBackendName,
  parseArgs,
  protectedRunRoots,
  summarizeComparison,
  summarizeLaneComparability,
  tuiRowDuration,
} from "./surface-pilot.mjs";

const cell = (taskId, surface, status, extra = {}) => ({
  taskId, family: "bfcl", surface, status, answer: null, graded: null, durationMs: 1, error: null, ...extra,
});
const graded = (pass) => ({ status: "graded", pass, excluded: false, oracle: { pass } });

test("ARTIFACT_KIND is versioned and surfaces are the documented three", () => {
  assert.equal(ARTIFACT_KIND, "omega-surface-pilot-comparison/v2");
  assert.deepEqual([...SUPPORTED_SURFACES], ["tui", "managed", "browser"]);
});

test("parseArgs: spec path is required and surfaces default to tui,managed", () => {
  const parsed = parseArgs(["/tmp/spec.json"]);
  assert.equal(parsed.specPath, "/tmp/spec.json");
  assert.deepEqual(parsed.surfaces, ["tui", "managed"]);
  assert.equal(parsed.outDir, null);
  assert.throws(() => parseArgs([]), /usage: node surface-pilot\.mjs/);
});

test("parseArgs: --surfaces parses, normalizes, and de-duplicates", () => {
  const parsed = parseArgs(["s.json", "--surfaces", " TUI , managed ,browser,tui"]);
  assert.deepEqual(parsed.surfaces, ["tui", "managed", "browser"]);
});

test("parseArgs: --out is captured and order does not matter", () => {
  const parsed = parseArgs(["--out", "/tmp/out", "s.json", "--surfaces", "managed"]);
  assert.equal(parsed.specPath, "s.json");
  assert.equal(parsed.outDir, "/tmp/out");
  assert.deepEqual(parsed.surfaces, ["managed"]);
});

test("parseArgs: rejects unknown surfaces, unknown flags, extra positionals, empty values", () => {
  assert.throws(() => parseArgs(["s.json", "--surfaces", "desktop"]), /unknown surface: desktop/);
  assert.throws(() => parseArgs(["s.json", "--wat"]), /unknown option: --wat/);
  assert.throws(() => parseArgs(["a.json", "b.json"]), /unexpected positional argument: b\.json/);
  assert.throws(() => parseArgs(["s.json", "--surfaces", " , "]), /at least one surface/);
  assert.throws(() => parseArgs(["s.json", "--out", "  "]), /--out requires a directory/);
});

test("assertSafeOutDir: refuses campaign run trees, private ledger dirs, and $HOME", () => {
  assert.throws(() => assertSafeOutDir("/Users/x/omega-bench-runs/goal10k/runs"), /campaign run/);
  assert.throws(() => assertSafeOutDir("/tmp/pilot/runs/.private"), /private ledger dir/);
  assert.throws(() => assertSafeOutDir("/Users/x", { home: "/Users/x" }), /\$HOME/);
  assert.equal(assertSafeOutDir("/tmp/pilot-out", { home: "/Users/x" }), "/tmp/pilot-out");
});

// --- D2: the guard must refuse the REAL canonical runs root, which carries no blocked name ---------

test("D2 assertSafeOutDir: the REAL tuiSimulationRunsDir() is refused by resolved-path containment", () => {
  const runsRoot = tuiSimulationRunsDir();
  assert.ok(!runsRoot.includes("omega-bench-runs") && !runsRoot.includes("goal10k"),
    "precondition: the canonical runs root carries none of the blocklisted names, so only containment can catch it");
  assert.throws(() => assertSafeOutDir(runsRoot), /campaign run root/);
  assert.throws(() => assertSafeOutDir(`${runsRoot}/surface-pilot-1`), /is inside/);
  assert.ok(protectedRunRoots().includes(runsRoot), "the canonical runs root must be in the protected set");
});

test("D2 assertSafeOutDir: containment is tested in both directions and honours configured roots", () => {
  const roots = ["/data/campaign/runs"];
  assert.throws(() => assertSafeOutDir("/data/campaign/runs/shard-1", { runRoots: roots, home: "/h" }), /is inside/);
  assert.throws(() => assertSafeOutDir("/data/campaign", { runRoots: roots, home: "/h" }), /contains/);
  assert.equal(assertSafeOutDir("/data/campaign/runs-elsewhere", { runRoots: roots, home: "/h" }), "/data/campaign/runs-elsewhere",
    "a sibling that merely shares a string prefix is NOT containment");
  assert.equal(assertSafeOutDir("/data/pilot", { runRoots: roots, home: "/h" }), "/data/pilot");
  assert.ok(protectedRunRoots({ env: { TUI_SIM_RUN_DIR: "/data/live/runs" }, home: "/h" }).includes("/data/live/runs"));
});

test("classifyAnswer: only a non-empty string is an answer", () => {
  assert.deepEqual(classifyAnswer("391"), { status: "answer", answer: "391", reason: null });
  const fenced = "```python\ndef f():\n    return 1\n```";
  assert.equal(classifyAnswer(fenced).answer, fenced, "multi-line fenced code must survive verbatim");
  for (const empty of [undefined, null, "", "   \n\t "]) {
    const out = classifyAnswer(empty);
    assert.equal(out.status, "no-answer", `${JSON.stringify(empty)} must be no-answer`);
    assert.equal(out.answer, null);
    assert.ok(typeof out.reason === "string" && out.reason.length > 0, "no-answer must carry a reason");
  }
  // a non-string (e.g. an object leaked from a result shape) is no-answer, not a coerced string
  assert.equal(classifyAnswer({ text: "hi" }).status, "no-answer");
});

// --- D1: a grader that never ran is not a wrong answer --------------------------------------------

test("D1 classifyOracle: fail-closed / never-ran oracles are ungraded, real verdicts are graded", () => {
  assert.deepEqual(classifyOracle({ pass: true, evidence: { evaluated: true } }), { status: "graded", pass: true, reason: null });
  assert.deepEqual(classifyOracle({ pass: false, evidence: { evaluated: true } }), { status: "graded", pass: false, reason: null });
  for (const oracle of [
    { pass: false, evidence: { failClosed: true } },
    { pass: false, evidence: { evaluated: false } },
    { pass: false, checks: [{ id: "bfcl_ast_checker_ran", pass: false }] },
    { pass: false, checks: [{ id: "grader_ran", pass: false }, { id: "ast_checker", pass: true }] },
    { pass: null, excluded: true },
    undefined,
  ]) {
    const out = classifyOracle(oracle);
    assert.equal(out.status, "ungraded", `${JSON.stringify(oracle)} must be ungraded`);
    assert.equal(out.pass, null);
    assert.ok(typeof out.reason === "string" && out.reason.length > 0, "ungraded must carry a reason");
  }
  // a passing *_ran check is exactly what a grader that DID run looks like
  assert.equal(classifyOracle({ pass: false, checks: [{ id: "bfcl_ast_checker_ran", pass: true }] }).status, "graded");
});

test("D1 gradeAnswer: the REAL bfcl evaluator's fail-closed result is excluded, never banked as a fail", async () => {
  // The real evaluator rejects this record before it can spawn the shim: no python, no network.
  const task = { id: "bfcl-fail-closed", family: "bfcl", bfcl: {} };
  const oracle = evaluateBfclTask(task, { answer: "[f(x=1)]" });
  assert.equal(oracle.pass, false, "precondition: the real evaluator fails closed with pass:false");
  assert.equal(oracle.excluded, undefined, "precondition: it carries NO excluded key — only structure identifies it");
  assert.equal(oracle.evidence.failClosed, true);
  assert.equal(oracle.checks[0].id, "bfcl_ast_checker_ran");
  assert.equal(oracle.checks[0].pass, false);

  const result = await gradeAnswer(task, "[f(x=1)]");
  assert.equal(result.status, "ungraded", "an infrastructure failure is not a wrong model answer");
  assert.equal(result.pass, null);
  assert.equal(result.excluded, true);
  assert.match(String(result.error), /bfclCategory|sourceId|BFCL/u);
});

test("D1 summarizeComparison: ungraded rows are bucketed and never touch the pass rate", () => {
  const summary = summarizeComparison([
    cell("t1", "managed", "graded", { graded: graded(true) }),
    cell("t2", "managed", "ungraded", { graded: { status: "ungraded", pass: null, excluded: true }, error: "grader failed closed" }),
    cell("t3", "managed", "graded", { graded: graded(false) }),
  ]);
  const managed = summary.surfaces.managed;
  assert.equal(managed.ungraded, 1);
  assert.equal(managed.error, 0, "a fail-closed grader is not a harness error row");
  assert.equal(managed.graded, 2);
  assert.equal(managed.passRate, 0.5, "the ungraded row must not enter the denominator");
});

test("cellVerdict: only a graded boolean is comparable", () => {
  assert.equal(cellVerdict(cell("t", "tui", "graded", { graded: graded(true) })), true);
  assert.equal(cellVerdict(cell("t", "tui", "graded", { graded: graded(false) })), false);
  assert.equal(cellVerdict(cell("t", "tui", "graded", { graded: { pass: null, excluded: true } })), null);
  assert.equal(cellVerdict(cell("t", "tui", "ungraded", { graded: { pass: null, excluded: true } })), null);
  assert.equal(cellVerdict(cell("t", "tui", "no-answer")), null);
  assert.equal(cellVerdict(cell("t", "tui", "unsupported")), null);
  assert.equal(cellVerdict(undefined), null);
});

// --- D3: lane composition disclosure --------------------------------------------------------------

test("D3 summarizeLaneComparability: identical lanes are comparable and warn about nothing", () => {
  const lane = { toolNames: ["shell", "file_read"], maxTurns: SURFACE_MAX_TURNS, isolation: "host", approvalPolicy: "require_approval" };
  const out = summarizeLaneComparability({ managed: lane, browser: { ...lane, toolNames: ["file_read", "shell"] } });
  assert.equal(out.comparable, true, "tool order must not count as a difference");
  assert.deepEqual(out.warnings, []);
});

test("D3 summarizeLaneComparability: a different toolkit or turn budget is a LOUD warning", () => {
  const out = summarizeLaneComparability({
    managed: { toolNames: ["file_read"], maxTurns: 4, isolation: "host", approvalPolicy: "deny" },
    tui: { toolNames: ["file_read", "shell", "file_write"], maxTurns: null, isolation: "docker", approvalPolicy: "product" },
  });
  assert.equal(out.comparable, false);
  const text = out.warnings.join("\n");
  assert.match(text, /TOOL INVENTORY DIFFERS/u);
  assert.match(text, /shell/u, "the warning must name the tools one lane is missing");
  assert.match(text, /TURN BUDGET DIFFERS/u);
  assert.match(text, /EXECUTION ISOLATION DIFFERS/u);
  assert.match(text, /APPROVAL POSTURE DIFFERS/u);
  assert.equal(out.lanes.managed.maxTurns, 4, "the artifact keeps the recorded per-lane composition");
});

test("D3 summarizeLaneComparability: a single lane cannot be compared with anything", () => {
  const out = summarizeLaneComparability({ managed: { toolNames: ["shell"], maxTurns: SURFACE_MAX_TURNS } });
  assert.equal(out.comparable, null);
  assert.deepEqual(out.warnings, []);
});

test("D3 SURFACE_MAX_TURNS is ONE constant for every lane this pilot controls", () => {
  assert.equal(typeof SURFACE_MAX_TURNS, "number");
  assert.ok(SURFACE_MAX_TURNS > 0);
});

// --- D4: a batch number is never a per-task number ------------------------------------------------

test("D4 tuiRowDuration: with no per-task timing the row is null and batch-labelled", () => {
  const out = tuiRowDuration({ id: "t1", summary: { taskOk: true } }, 90_000);
  assert.equal(out.durationMs, null, "the batch wall clock must never be stamped on a task");
  assert.equal(out.durationScope, "batch");
  assert.equal(out.batchDurationMs, 90_000);
});

test("D4 tuiRowDuration: a real per-task field is used and labelled task-scoped", () => {
  assert.deepEqual(tuiRowDuration({ durationMs: 1234 }, 90_000), { durationMs: 1234, durationScope: "task", batchDurationMs: 90_000 });
  assert.deepEqual(tuiRowDuration({ campaign: { duration_ms: 42 } }, null), { durationMs: 42, durationScope: "task", batchDurationMs: null });
  const spanned = tuiRowDuration({ startedAt: "2026-08-02T00:00:00.000Z", finishedAt: "2026-08-02T00:00:12.000Z" }, 90_000);
  assert.deepEqual(spanned, { durationMs: 12_000, durationScope: "task", batchDurationMs: 90_000 });
  assert.equal(tuiRowDuration({ durationMs: Number.NaN }, 5).durationScope, "batch", "a non-finite number is not a duration");
});

// --- D5: the TUI child environment is an explicit allowlist ---------------------------------------

test("D5 buildTuiChildEnv: inherited harness knobs are DROPPED, not passed through", () => {
  const base = {
    PATH: "/usr/bin", HOME: "/Users/x", LANG: "en_US.UTF-8", CODEX_HOME: "/Users/x/.codex",
    TUI_SIM_BACKEND: "echo", TUI_SIM_RESULT_BASENAME: "other-result.json", TUI_SIM_BATCH_WIDTH: "8",
    OMEGA_TB_MAX_TURNS: "unbounded", AWS_SECRET_ACCESS_KEY: "leak-me",
  };
  const { env, dropped, overridden } = buildTuiChildEnv(base, { TUI_SIM_BACKEND: "codex", TUI_SIM_RUN_DIR: "/tmp/pilot/runs" });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/Users/x");
  assert.equal(env.CODEX_HOME, "/Users/x/.codex");
  assert.equal(env.TUI_SIM_BACKEND, "codex", "the pilot's own override wins over the inherited mock backend");
  assert.equal(env.TUI_SIM_RUN_DIR, "/tmp/pilot/runs");
  assert.equal(env.TUI_SIM_RESULT_BASENAME, undefined, "an inherited ledger basename would move the ledger this lane reads");
  assert.equal(env.TUI_SIM_BATCH_WIDTH, undefined);
  assert.equal(env.OMEGA_TB_MAX_TURNS, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined, "only the allowlist crosses the boundary");
  assert.deepEqual(dropped, ["OMEGA_TB_MAX_TURNS", "TUI_SIM_BATCH_WIDTH", "TUI_SIM_RESULT_BASENAME"]);
  assert.deepEqual(overridden, ["TUI_SIM_BACKEND"]);
  assert.ok(TUI_ENV_ALLOWLIST.includes("PATH"));
  for (const forbidden of TUI_ENV_NEVER_INHERIT) {
    assert.ok(!TUI_ENV_ALLOWLIST.includes(forbidden), `${forbidden} must never be inheritable`);
  }
  // the image pins ARE inheritable: dropping them would force a docker rebuild
  assert.ok(TUI_ENV_ALLOWLIST.includes("TUI_SIM_SANDBOX_IMAGE") && TUI_ENV_ALLOWLIST.includes("TUI_SIM_SANDBOX_NO_BUILD"));
  const pinned = buildTuiChildEnv({ TUI_SIM_SANDBOX_IMAGE: "omega/model-sandbox:pinned", TUI_SIM_FIXTURE_PLAN_ONLY: "1" }, {});
  assert.equal(pinned.env.TUI_SIM_SANDBOX_IMAGE, "omega/model-sandbox:pinned");
  assert.equal(pinned.env.TUI_SIM_FIXTURE_PLAN_ONLY, undefined, "a fixture-only plan flag would stop the model from ever running");
});

test("D5 assertRealCampaignBackend: a mock/echo/fixture provider ABORTS instead of being graded", () => {
  for (const mock of ["echo", "mock", "codex-mock", "fixture", "probe", "MOCK"]) {
    assert.equal(isMockBackendName(mock), true, `${mock} must read as a mock provider`);
    assert.throws(() => assertRealCampaignBackend(mock), /MOCK provider/u);
  }
  assert.throws(() => assertRealCampaignBackend("  "), /empty TUI_SIM_BACKEND/u);
  assert.equal(isMockBackendName("codex"), false);
  assert.equal(assertRealCampaignBackend("codex"), "codex");
});

// --- D3/D6 support: the in-process lanes' exec really runs, bounded and confined ------------------

test("D6/D3 hostExec: a real bounded exec in the drive's own workspace, never a stub that lies", async () => {
  const root = mkdtempSync(join(tmpdir(), "surface-pilot-exec-"));
  try {
    const exec = hostExec(root);
    const ok = await exec({ rootDir: root }, { command: "sh", args: ["-c", "echo hi; pwd; echo boom >&2"] });
    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /^hi\n/u, "a stub returning empty stdout would make every shell tool lie");
    assert.match(ok.stdout, new RegExp(`${realpathSync(root).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\n`, "u"), "commands run inside the drive's workspace");
    assert.equal(ok.stderr, "boom\n");
    assert.equal(ok.timedOut, false);
    const missing = await exec({ rootDir: root }, { command: "no-such-binary-surface-pilot", args: [] });
    assert.equal(missing.exitCode, 127, "a missing binary is a non-zero exit, not a thrown drive");
    assert.equal(missing.timedOut, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- rollups ---------------------------------------------------------------------------------------

test("summarizeComparison: a no-answer is excluded from the pass rate, never counted as a fail", () => {
  const summary = summarizeComparison([
    cell("t1", "managed", "graded", { graded: graded(true) }),
    cell("t2", "managed", "no-answer", { error: "answer is empty text" }),
    cell("t3", "managed", "graded", { graded: graded(false) }),
  ]);
  const managed = summary.surfaces.managed;
  assert.equal(managed.total, 3);
  assert.equal(managed.graded, 2);
  assert.equal(managed.pass, 1);
  assert.equal(managed.fail, 1);
  assert.equal(managed.noAnswer, 1);
  assert.equal(managed.passRate, 0.5, "denominator must be graded rows only, not 3");
});

test("summarizeComparison: excluded/error/unsupported rows are bucketed and never graded", () => {
  const summary = summarizeComparison([
    cell("t1", "tui", "graded", { graded: { pass: null, excluded: true } }),
    cell("t2", "tui", "error", { error: "batch-drive exited 1" }),
    cell("t3", "browser", "unsupported", { error: "no chromium" }),
  ]);
  assert.equal(summary.surfaces.tui.excluded, 1);
  assert.equal(summary.surfaces.tui.error, 1);
  assert.equal(summary.surfaces.tui.graded, 0);
  assert.equal(summary.surfaces.tui.passRate, null, "no graded rows means no pass rate, not 0");
  assert.equal(summary.surfaces.browser.unsupported, 1);
  assert.equal(summary.surfaces.browser.passRate, null);
});

test("summarizeComparison: agreement is agree / disagree / insufficient", () => {
  const summary = summarizeComparison([
    cell("agree", "tui", "graded", { graded: graded(true), answer: "391" }),
    cell("agree", "managed", "graded", { graded: graded(true), answer: " 391 " }),
    cell("split", "tui", "graded", { graded: graded(true), answer: "a" }),
    cell("split", "managed", "graded", { graded: graded(false), answer: "b" }),
    cell("lonely", "tui", "graded", { graded: graded(true), answer: "x" }),
    cell("lonely", "managed", "no-answer"),
  ]);
  const byId = Object.fromEntries(summary.tasks.map((t) => [t.taskId, t]));
  assert.equal(byId.agree.agreement, "agree");
  assert.equal(byId.split.agreement, "disagree");
  assert.equal(byId.lonely.agreement, "insufficient", "one comparable verdict cannot agree with anything");
  assert.deepEqual(summary.agreement, { agree: 1, disagree: 1, insufficient: 1 });
  assert.deepEqual(byId.split.verdicts, { tui: true, managed: false });
  assert.deepEqual(byId.lonely.statuses, { tui: "graded", managed: "no-answer" });
});

test("summarizeComparison: answersIdentical compares trimmed text and is null below two answers", () => {
  const summary = summarizeComparison([
    cell("same", "tui", "graded", { graded: graded(true), answer: "391\n" }),
    cell("same", "managed", "graded", { graded: graded(true), answer: "  391" }),
    cell("diff", "tui", "graded", { graded: graded(true), answer: "391" }),
    cell("diff", "managed", "graded", { graded: graded(true), answer: "391.0" }),
    cell("one", "tui", "graded", { graded: graded(true), answer: "391" }),
  ]);
  const byId = Object.fromEntries(summary.tasks.map((t) => [t.taskId, t]));
  assert.equal(byId.same.answersIdentical, true);
  assert.equal(byId.diff.answersIdentical, false, "same verdict can still be a different answer");
  assert.equal(byId.diff.agreement, "agree");
  assert.equal(byId.one.answersIdentical, null);
});

test("summarizeComparison: empty input yields empty, non-crashing rollups", () => {
  const summary = summarizeComparison([]);
  assert.deepEqual(summary.surfaces, {});
  assert.deepEqual(summary.tasks, []);
  assert.deepEqual(summary.agreement, { agree: 0, disagree: 0, insufficient: 0 });
});
