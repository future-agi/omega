// The minimal staged ctx for a candidate's runner under the sandbox (lead ruling 2026-11-20, item 1): only the execution helpers the
// runner loads for the AGENT side, copied into the run's own directory and checked against the operator copy; never a grader,
// reference, checksum or gate-record file. Run: node --test rsi/components/runner-ctx.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AGENT_CTX_FILES } from "../runtime/runner-agent-loads.mjs";
import { stageRunnerCtx } from "./runner-ctx.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let root, ctx;
before(() => {
  root = mkdtempSync(join(tmpdir(), "runner-ctx-"));
  ctx = join(root, "ctx");
  mkdirSync(ctx);
  writeFileSync(join(ctx, "arc_exec.py"), "# arc exec helper\n");
  writeFileSync(join(ctx, "sandbox_preamble.py"), "# preamble\n");
  // Operator files that must never reach the candidate's ctx.
  writeFileSync(join(ctx, "grader.py"), "ANSWERS = 1\n");
  writeFileSync(join(ctx, "gate-record.json"), "{}");
  writeFileSync(join(ctx, "checksums.sha256"), "00");
  mkdirSync(join(ctx, "ARC-AGI-2"));
  writeFileSync(join(ctx, "ARC-AGI-2/answers.json"), "[]");
});
after(() => rmSync(root, { recursive: true, force: true }));

test("STAGED-CTX-ALLOWLIST-IS-THE-RUNNERS-AGENT-LOADS: the allowlist is the one table omega-org.mjs reads its two ctx helpers from", () => {
  assert.deepEqual(Object.values(AGENT_CTX_FILES).map((item) => item.file).sort(), ["arc_exec.py", "sandbox_preamble.py"]);
  const runner = readFileSync(new URL("../runtime/omega-org.mjs", import.meta.url), "utf8");
  assert.match(runner, /runner-agent-loads\.mjs/, "omega-org.mjs imports the table");
  assert.doesNotMatch(runner, /resolve\(CTX, "arc_exec\.py"\)|resolve\(CTX, "sandbox_preamble\.py"\)/, "no second hand-kept name for either file");
});

test("STAGED-CTX-ONLY-THE-HELPERS: the staged dir holds exactly the two helpers, byte-identical to the operator copies", () => {
  const dest = join(root, "run1");
  const staged = stageRunnerCtx({ ctx, dest });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.deepEqual(readdirSync(dest).sort(), ["arc_exec.py", "sandbox_preamble.py"]);
  for (const name of ["arc_exec.py", "sandbox_preamble.py"]) assert.equal(sha(readFileSync(join(dest, name))), sha(readFileSync(join(ctx, name))));
  assert.deepEqual(staged.files.map((file) => file.name).sort(), ["arc_exec.py", "sandbox_preamble.py"]);
});

test("STAGED-CTX-POINTED-BY-LAUNCH-ENV-ONLY: the runner is pointed at the staged files by launch variables, not by its ctx root", () => {
  const dest = join(root, "run2");
  const staged = stageRunnerCtx({ ctx, dest });
  assert.deepEqual(staged.env, { OMEGA_ARC_EXEC: join(dest, "arc_exec.py"), OMEGA_SANDBOX_PREAMBLE: join(dest, "sandbox_preamble.py") });
  assert.equal(Object.hasOwn(staged.env, "OMEGA_CTX"), false);
});

test("STAGED-CTX-NEVER-GRADER-REFERENCE-OR-GATE-FILES: nothing else in the operator ctx is staged, whatever the ctx holds", () => {
  const dest = join(root, "run3");
  stageRunnerCtx({ ctx, dest });
  for (const name of ["grader.py", "gate-record.json", "checksums.sha256", "ARC-AGI-2"]) assert.equal(existsSync(join(dest, name)), false, name);
});

test("STAGED-CTX-REFUSES-A-MISSING-OR-LINKED-HELPER: a helper that is missing, or is a symlink out of the ctx, stages nothing", () => {
  const bad = join(root, "ctx-bad");
  mkdirSync(bad);
  writeFileSync(join(bad, "arc_exec.py"), "x");
  const missing = stageRunnerCtx({ ctx: bad, dest: join(root, "run4") });
  assert.equal(missing.ok, false);
  assert.match(missing.verdict, /sandbox_unavailable: runner-ctx/);
  assert.equal(existsSync(join(root, "run4", "arc_exec.py")), false, "nothing is left behind on a refusal");
  writeFileSync(join(bad, "outside.py"), "secret");
  symlinkSync(join(bad, "outside.py"), join(bad, "sandbox_preamble.py"));
  const linked = stageRunnerCtx({ ctx: bad, dest: join(root, "run5") });
  assert.equal(linked.ok, false);
  assert.match(linked.verdict, /sandbox_unavailable: runner-ctx/);
  assert.equal(existsSync(join(root, "run5")) && readdirSync(join(root, "run5")).length > 0, false);
});

test("STAGED-CTX-CHECKS-THE-COPY-AGAINST-THE-OPERATOR-FILE: a helper that changes between read and stage is refused", () => {
  const racy = join(root, "ctx-racy");
  mkdirSync(racy);
  writeFileSync(join(racy, "arc_exec.py"), "a");
  writeFileSync(join(racy, "sandbox_preamble.py"), "b");
  const staged = stageRunnerCtx({ ctx: racy, dest: join(root, "run6"), afterRead: () => writeFileSync(join(racy, "arc_exec.py"), "changed") });
  assert.equal(staged.ok, false);
  assert.match(staged.verdict, /sandbox_unavailable: runner-ctx/);
});
