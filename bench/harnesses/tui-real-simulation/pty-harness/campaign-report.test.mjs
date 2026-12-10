import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
import {
  aggregate,
  dedupeById,
  formatTable,
  isNonTerminal,
  oracleVerdictRecorded,
  provenanceFor,
  GRADER_PROVENANCE,
} from "./campaign-report.mjs";

const graded = (id, family, taskOk, oraclePass, reason = "pass") => ({
  id,
  family,
  campaign: { executed: true, evaluator_ran: true },
  summary: { settled: true, taskOk, reason },
  oracle: { pass: oraclePass },
});

test("a non-terminal attempt is excluded from the pass-rate denominator", () => {
  // The rule that matters: a crashed attempt is not a failed attempt. If the crash were
  // folded into the denominator the reported rate would improve as the harness got sicker.
  const rows = [
    graded("a", "bfcl", true, true),
    { id: "b", family: "bfcl", campaign: { executed: false, evaluator_ran: false }, summary: {} },
  ];
  const [bfcl] = aggregate(rows);
  assert.equal(bfcl.graded, 1, "only the graded attempt counts toward the denominator");
  assert.equal(bfcl.taskPass, 1);
  assert.equal(bfcl.nonTerminal, 1);
  assert.equal(bfcl.attempts, 2, "attempts still records the crash");
});

test("each of the three non-terminal signals is detected", () => {
  assert.equal(isNonTerminal({ campaign: { executed: false } }), true);
  assert.equal(isNonTerminal({ campaign: { evaluator_ran: false } }), true);
  assert.equal(isNonTerminal({ summary: { settled: false } }), true);
  assert.equal(isNonTerminal(graded("a", "bfcl", true, true)), false);
});

test("task-pass and oracle-pass are counted independently", () => {
  // These genuinely disagree in practice: on evalplus-HumanEval-54 the official grader
  // passed the answer and the harness still vetoed the task. Collapsing them would hide
  // that class of product defect.
  const [evalplus] = aggregate([graded("x", "evalplus", false, true, "error-surfaced")]);
  assert.equal(evalplus.taskPass, 0);
  assert.equal(evalplus.oraclePass, 1);
  assert.deepEqual(evalplus.reasons, { "error-surfaced": 1 });
});

test("families we grade ourselves are never labelled OFFICIAL", () => {
  for (const family of ["browsecomp", "webvoyager", "tau2-telecom"]) {
    assert.equal(provenanceFor(family).class, "OURS", `${family} must be OURS`);
  }
  for (const family of ["bfcl", "bigcodebench", "evalplus", "terminal-bench", "toolathlon"]) {
    assert.equal(provenanceFor(family).class, "OFFICIAL", `${family} must be OFFICIAL`);
  }
  assert.equal(provenanceFor("webarena").class, "PORT");
});

test("an unmapped family is UNKNOWN rather than assumed official", () => {
  const provenance = provenanceFor("some-new-benchmark");
  assert.equal(provenance.class, "UNKNOWN");
  assert.match(provenance.grader, /do not report/);
});

test("the rendered table carries the not-official warning on every OURS row", () => {
  const table = formatTable(aggregate([graded("b", "browsecomp", false, true, "error-surfaced")]));
  assert.match(table, /browsecomp \| OURS — not an official score/);
});

test("the report emits no blended pass rate", () => {
  // Guards rule 1 structurally: if someone adds an aggregate field, this fails.
  const buckets = aggregate([graded("a", "bfcl", true, true), graded("b", "evalplus", false, false)]);
  assert.equal(buckets.length, 2);
  for (const bucket of buckets) {
    assert.ok(Number.isInteger(bucket.graded) && bucket.graded > 0, "every rate has its own denominator");
  }
  assert.ok(!Object.keys(buckets).includes("overall"));
});

test("a later record supersedes an earlier one for the same task", () => {
  const rows = dedupeById([graded("dup", "bfcl", false, false), graded("dup", "bfcl", true, true)]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].summary.taskOk, true, "the in-flight shard result wins");
});

test("every gradeable family in the campaign has an explicit provenance entry", () => {
  for (const family of ["bfcl", "bigcodebench", "evalplus", "browsecomp", "webvoyager", "tau2-telecom"]) {
    assert.ok(GRADER_PROVENANCE[family], `${family} must be mapped before it can be reported`);
  }
});

// ── Regression: a graded verdict is a graded verdict, even when the turn never settled ──────────
// `swebench-django__django-16657` produced a patch that PASSES the official hidden tests, and the
// wall clock cut the turn afterwards. Dropping it removed a real result from both the numerator and
// the denominator — the report silently unmeasured work the official grader had already scored.
const unsettled = (id, family, oraclePass, answer = "", reason = "timeout") => ({
  id,
  family,
  campaign: { executed: true, evaluator_ran: true },
  summary: { settled: false, taskOk: false, reason },
  oracle: { required: true, pass: oraclePass, evidence: { evaluated: true } },
  answer,
});

test("an unsettled turn whose official grader passed the produced artifact is graded, not dropped", () => {
  // Empty chat answer on purpose: SWE-bench grades a PATCH, and the grader's pass is the evidence
  // that an artifact existed.
  const [swe] = aggregate([unsettled("swebench-django__django-16657", "swe-bench", true)]);
  assert.equal(swe.graded, 1, "the official verdict puts it in the denominator");
  assert.equal(swe.oraclePass, 1, "...and in the oracle numerator");
  assert.equal(swe.nonTerminal, 0);
  assert.equal(swe.gradedUnsettled, 1, "the unsettled turn stays visible as its own count");
  assert.deepEqual(swe.reasons, { timeout: 1 });
});

test("admitting unsettled-but-graded attempts cannot flatter a rate", () => {
  // The symmetry is the safety property: a produced answer the grader REJECTED is admitted too.
  const [bucket] = aggregate([
    unsettled("kept-pass", "browsecomp", true, "Explanation: … Answer: Kody Brown"),
    unsettled("kept-fail", "browsecomp", false, "Google Maps shows a limited view for that area"),
  ]);
  assert.equal(bucket.graded, 2);
  assert.equal(bucket.oraclePass, 1);
  assert.equal(bucket.taskPass, 0);
  assert.equal(bucket.gradedUnsettled, 2);
});

// ── Regression: ADMISSION MUST NOT DEPEND ON THE VERDICT ────────────────────────────────────────
// The bug this locks out. Until 2026-07-27 the admission predicate short-circuited on
// `oracle.pass === true` and only then fell through to a non-empty-answer requirement — so an
// empty-answer PASS was admitted and an empty-answer FAIL was dropped. The doc comment called that
// "deliberately symmetric". It was selection on outcome: identical numerators, a denominator that
// only ever shrank, so the reported rate could only ever be biased UPWARD. On the live campaign it
// admitted 1 empty-answer pass and dropped 15 empty-answer fails, printing browsecomp oracle-pass
// as 3/6 (50.0%) instead of 3/15 (20.0%).
//
// The invariant asserted from here down is: rows that differ ONLY in `oracle.pass` must receive
// the SAME admission decision. Any future rule that peeks at the score — directly, or through a
// score-correlated proxy such as answer emptiness — fails these.

test("an empty-answer PASS and an empty-answer FAIL are admitted by the SAME predicate", () => {
  // This is the exact pair the old rule split. Construct two rows that are byte-identical apart
  // from the verdict; both produced no answer, both had their oracle run.
  const emptyPass = unsettled("empty-pass", "browsecomp", true, "");
  const emptyFail = unsettled("empty-fail", "browsecomp", false, "");

  assert.equal(
    oracleVerdictRecorded(emptyPass),
    oracleVerdictRecorded(emptyFail),
    "admission must not differ on the verdict alone",
  );
  assert.equal(isNonTerminal(emptyPass), isNonTerminal(emptyFail), "…and neither may terminality");

  // The old rule scored this bucket 1/1 (100.0%). The honest figure is 1/2 (50.0%).
  const [bucket] = aggregate([emptyPass, emptyFail]);
  assert.equal(bucket.graded, 2, "both empty-answer attempts enter the denominator");
  assert.equal(bucket.oraclePass, 1);
  assert.equal(bucket.nonTerminal, 0);
  assert.equal(bucket.gradedUnsettled, 2, "the unsettled surface defect stays visible on both");
});

test("flipping ONLY the verdict never changes whether a row is gradeable", () => {
  // Exhaustive over the shapes the live stream actually produces: with/without an answer field,
  // with/without an `evidence.evaluated` marker. `oracle.pass` may be read for its type, never
  // for its value.
  const shapes = [
    { label: "no answer field at all", answer: undefined, evidence: undefined },
    { label: "empty answer", answer: "", evidence: undefined },
    { label: "whitespace answer", answer: "   ", evidence: undefined },
    { label: "real answer", answer: "Exact Answer: Kody Brown", evidence: undefined },
    { label: "evaluator declared it ran", answer: "", evidence: { evaluated: true } },
    { label: "evaluator declared it did NOT run", answer: "", evidence: { evaluated: false, failClosed: true } },
  ];
  for (const shape of shapes) {
    const row = (pass) => {
      const built = {
        id: `row-${pass}`,
        family: "browsecomp",
        campaign: { executed: true, evaluator_ran: true },
        summary: { settled: false, taskOk: false, reason: "timeout" },
        oracle: { required: true, pass, ...(shape.evidence ? { evidence: shape.evidence } : {}) },
      };
      if (shape.answer !== undefined) built.answer = shape.answer;
      return built;
    };
    assert.equal(
      oracleVerdictRecorded(row(true)),
      oracleVerdictRecorded(row(false)),
      `verdict must not change admission — ${shape.label}`,
    );
    assert.equal(isNonTerminal(row(true)), isNonTerminal(row(false)), `…nor terminality — ${shape.label}`);
  }
});

test("the asymmetric rule is gone: a dropped empty FAIL can no longer flatter a family", () => {
  // A miniature of the measured live shape — one produced win, one empty-answer loss. Under the
  // old rule this printed 1/1 (100.0%); the honest number is 1/2 (50.0%). Asserting the RATE, not
  // just the flag, is what makes this a measurement-integrity test rather than a unit test.
  const buckets = aggregate([
    unsettled("won", "browsecomp", true, "Exact Answer: Kody Brown"),
    unsettled("lost-empty", "browsecomp", false),
  ]);
  const [browsecomp] = buckets;
  assert.equal(browsecomp.graded, 2);
  assert.equal(browsecomp.oraclePass, 1);
  assert.match(formatTable(buckets), /1\/2 \(50\.0%\)/, "the rate itself must reflect the dropped fail");
});

test("an oracle that never RAN is still non-terminal, whichever way its placeholder verdict reads", () => {
  // The genuine intent the old rule was reaching for, kept and made verdict-blind. A fail-closed
  // placeholder is not a measurement — and it is excluded for BOTH verdicts, so excluding it
  // cannot move a rate in a preferred direction.
  for (const pass of [true, false]) {
    assert.equal(
      isNonTerminal({
        id: `failclosed-${pass}`,
        family: "browsecomp",
        campaign: { executed: true, evaluator_ran: true },
        summary: { settled: false },
        oracle: { required: true, pass, evidence: { evaluated: false, failClosed: true } },
      }),
      true,
      "a fail-closed placeholder never enters a denominator",
    );
  }
  const [bucket] = aggregate([
    { id: "a", family: "browsecomp", campaign: { executed: true, evaluator_ran: true }, summary: { settled: false }, oracle: { required: true, pass: true, evidence: { evaluated: false } } },
    { id: "b", family: "browsecomp", campaign: { executed: true, evaluator_ran: true }, summary: { settled: false }, oracle: { required: true, pass: false, evidence: { evaluated: false } } },
  ]);
  assert.equal(bucket.graded, 0, "neither is gradeable");
  assert.equal(bucket.nonTerminal, 2, "both are reported separately, as rule 3 requires");
});

test("the predicate reads oracle.pass for its TYPE and nothing else", () => {
  // Source-level guard. Reading `row.answer` here is what let the verdict in through the side
  // door once; a comparison against a pass VALUE is how it would get in next time.
  const source = oracleVerdictRecorded.toString();
  assert.ok(!/\brow\.answer\b/.test(source), "admission must not consult the answer text");
  assert.ok(
    !/oracle\.pass\s*===\s*(true|false)/.test(source),
    "admission must not branch on the verdict value",
  );
  assert.match(source, /typeof oracle\.pass !== "boolean"/, "…only on whether a verdict exists");
});

test("an unsettled turn with no usable oracle verdict is still non-terminal", () => {
  assert.equal(isNonTerminal({ summary: { settled: false } }), true);
  // An oracle that exists but never evaluated proves nothing.
  assert.equal(isNonTerminal({
    summary: { settled: false },
    oracle: { required: true, pass: true, evidence: { evaluated: false } },
  }), true);
  // Neither does an oracle the task did not require...
  assert.equal(isNonTerminal({
    summary: { settled: false },
    oracle: { required: false, pass: true },
    answer: "something",
  }), true);
  // ...nor one with no boolean verdict.
  assert.equal(isNonTerminal({ summary: { settled: false }, oracle: { required: true } }), true);
  // A task that never executed or never reached the evaluator stays non-terminal regardless.
  assert.equal(isNonTerminal({
    campaign: { executed: false },
    summary: { settled: false },
    oracle: { required: true, pass: true },
  }), true);
  assert.equal(isNonTerminal({
    campaign: { evaluator_ran: false },
    summary: { settled: false },
    oracle: { required: true, pass: true },
  }), true);
});

// An origin that served an anti-bot wall must be COUNTED and must NOT be quietly removed from any
// denominator. Naming it fixes a real distortion — a run the web refused was indistinguishable from
// a run the model got wrong. Shrinking the denominator would fix it in the direction that flatters
// us, and would make generous wall-detection profitable.
test("counts environment-blocked attempts without removing them from the pass denominator", () => {
  const rows = [
    {
      id: "webvoyager-a", family: "webvoyager",
      campaign: { executed: true, evaluator_ran: true },
      oracle: { required: true, pass: false, evidence: { evaluated: true } },
      summary: {
        reason: "environment-blocked", taskOk: false, settled: true,
        environmentBlocked: { kind: "anti-bot-challenge", vendors: ["recaptcha"], observations: 2 },
      },
    },
    {
      id: "webvoyager-b", family: "webvoyager",
      campaign: { executed: true, evaluator_ran: true },
      oracle: { required: true, pass: true, evidence: { evaluated: true } },
      summary: { reason: "pass", taskOk: true, settled: true },
    },
  ];

  const [bucket] = aggregate(rows);

  assert.equal(bucket.environmentBlocked, 1);
  // Both attempts remain in the denominator; only one passed.
  assert.equal(bucket.attempts, 2);
  assert.equal(bucket.taskPass, 1);
  assert.equal(bucket.graded, 2);
});

test("reports no environment-blocked count when no wall was observed", () => {
  const [bucket] = aggregate([
    {
      id: "bfcl-a", family: "bfcl",
      campaign: { executed: true, evaluator_ran: true },
      oracle: { required: true, pass: true, evidence: { evaluated: true } },
      summary: { reason: "pass", taskOk: true, settled: true },
    },
  ]);

  assert.equal(bucket.environmentBlocked, 0);
});

/**
 * The reporter and the selector must read the SAME ledger.
 *
 * `select-batch --skip-attempted` reads `runs/.private/result.json` and explains why: the public
 * mirror "records the same attempts but its evidence does not verify". This reporter used to read
 * only the public copy, so the two could disagree the moment either was edited — and on 2026-08-21
 * they did: 21 rows quarantined from the public copy were carried straight back by the next shard
 * from the private ledger, which is the one actually consulted.
 */
test("campaign-report prefers the private ledger over the public mirror", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-report-ledger-"));
  try {
    mkdirSync(join(root, "runs", ".private"), { recursive: true });
    const row = (id, taskOk) => ({
      id, family: "evalplus",
      campaign: { executed: true, evaluator_ran: true, accepted: true },
      summary: { settled: true, taskOk, reason: taskOk ? "pass" : "oracle-fail" },
      oracle: { required: true, pass: taskOk },
    });
    // The public mirror still claims a pass that the private ledger no longer contains.
    writeFileSync(join(root, "runs", "result.json"), JSON.stringify({ results: [row("stale-pass", true)] }));
    writeFileSync(join(root, "runs", ".private", "result.json"), JSON.stringify({ results: [row("real-fail", false)] }));

    const run = spawnSync(process.execPath, [resolve(here, "campaign-report.mjs"), root, "--json"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const buckets = JSON.parse(run.stdout);
    const total = buckets.reduce((sum, b) => sum + b.taskPass, 0);
    assert.equal(total, 0, "the report must reflect the private ledger, not the stale public mirror");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
