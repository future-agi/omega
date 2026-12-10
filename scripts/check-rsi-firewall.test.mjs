// Each failure rule of scripts/check-rsi-firewall.mjs (pnpm check:rsi-firewall), plus the repository passing it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkRsiFirewall, inspectRsiFirewall, namedLikeForbiddenModule, runSelftest } from "./check-rsi-firewall.mjs";
import { OMEGA_ORG_EDITABLE_MODULES, isHardDeniedSourceFile } from "../rsi/components/source-path-firewall.mjs";
import { classifyTouchedFiles } from "../rsi/runtime/rsi-git-matrix.mjs";

const REASON = "Role mandates and curiosity hints only; grades, gates, admits and ledgers nothing at all.";
const base = () => ({
  editable: { "society-genome-runtime.mjs": REASON },
  runnerModules: ["benchmark-graders.mjs", "oracle-router.mjs", "society-genome-runtime.mjs", "worker-prompt.mjs"],
  rsiFiles: [
    "rsi/components/population.mjs",
    "rsi/runtime/omega-org.mjs",
    "rsi/runtime/omega-org/benchmark-graders.mjs",
    "rsi/runtime/omega-org/society-genome-runtime.mjs",
  ],
  isDenied: isHardDeniedSourceFile,
  classify: classifyTouchedFiles,
  hintSources: { "hint table": ["rsi/components/brain-memory.mjs", "rsi/runtime/omega-org/society-genome-runtime.mjs"] },
  mutableOrganFiles: [{ id: "brain-memory", file: "rsi/components/brain-memory.mjs" }],
});
const failuresOf = (overrides) => inspectRsiFirewall({ ...base(), ...overrides }).failures.join("\n");

test("the repository passes the check (both selftests, agreement, editable list, hints, organ catalog)", async () => {
  const lines = [];
  const result = await checkRsiFirewall({ log: (line) => lines.push(line) });
  assert.equal(result.ok, true, lines.join("\n"));
  assert.deepEqual(Object.keys(OMEGA_ORG_EDITABLE_MODULES), ["society-genome-runtime.mjs"]);
});

test("a consistent fixture passes", () => {
  const result = inspectRsiFirewall(base());
  assert.equal(result.ok, true, result.failures.join("\n"));
});

test("an editable entry without a written reason fails", () => {
  assert.match(failuresOf({ editable: { "society-genome-runtime.mjs": "" } }), /has no written reason/);
  assert.match(failuresOf({ editable: { "society-genome-runtime.mjs": "ok" } }), /has no written reason/);
  assert.match(failuresOf({ editable: { "society-genome-runtime.mjs": null } }), /has no written reason/);
});

test("a grading, oracle, verifier, gating or promotion module on the editable list fails", () => {
  for (const [name, category] of [
    ["benchmark-graders.mjs", /grading/],
    ["oracle-router.mjs", /oracle/],
    ["verifier-runtime.mjs", /verifier/],
    ["candidate-gating-runtime.mjs", /gating/],
    ["evolution-runtime.mjs", /promotion/],
    ["post-oracle-runtime.mjs", /ledger/],
    ["runtime-security-policy.mjs", /firewall/],
  ]) {
    const out = failuresOf({ editable: { "society-genome-runtime.mjs": REASON, [name]: REASON }, runnerModules: [...base().runnerModules, name] });
    assert.match(out, new RegExp(name.replace(".", "\\.") + " is a [a-z/ ]*" + category.source));
  }
});

test("a new module named like a grader or gate cannot be listed", () => {
  const out = failuresOf({ editable: { "society-genome-runtime.mjs": REASON, "lenient-grader.mjs": REASON }, runnerModules: [...base().runnerModules, "lenient-grader.mjs"] });
  assert.match(out, /lenient-grader\.mjs is named like a grading/);
  assert.equal(namedLikeForbiddenModule("answer-gate.mjs"), true);
  assert.equal(namedLikeForbiddenModule("delegate-runtime.mjs"), false);
  assert.equal(namedLikeForbiddenModule("society-genome-runtime.mjs"), false);
});

test("an editable entry that is not a plain file in the directory fails", () => {
  assert.match(failuresOf({ editable: { "society-genome-runtime.mjs": REASON, "missing.mjs": REASON } }), /missing\.mjs is not a file in rsi\/runtime\/omega-org\//);
  assert.match(failuresOf({ editable: { "society-genome-runtime.mjs": REASON, "sub/x.mjs": REASON } }), /is not a plain \.mjs file name/);
});

test("a firewall without the directory rule fails (an unlisted module would pass)", () => {
  const patternsOnly = (file) => /(^|\/)omega-org\.mjs$/.test(file);
  const out = failuresOf({ isDenied: patternsOnly, classify: (files) => ({ decision: files.some(patternsOnly) ? "hard-deny" : "ordinary-source" }) });
  assert.match(out, /benchmark-graders\.mjs is not on the editable list but the firewall lets it through/);
  assert.match(out, /the directory rule is missing/);
});

test("a classifier that disagrees with the firewall fails", () => {
  const out = failuresOf({ classify: () => ({ decision: "ordinary-source" }) });
  assert.match(out, /classifier and firewall disagree on rsi\/runtime\/omega-org\/benchmark-graders\.mjs/);
  assert.match(out, /disagree on rsi\/runtime\/omega-org\/unreviewed-new-module\.mjs/);
});

test("a hint or a mutable organ that names a denied file fails", () => {
  assert.match(failuresOf({ hintSources: { "hint table": ["rsi/runtime/omega-org.mjs"] } }), /hint table names hard-denied file\(s\): rsi\/runtime\/omega-org\.mjs/);
  assert.match(failuresOf({ hintSources: { "hint table": ["rsi/runtime/omega-org/benchmark-graders.mjs"] } }), /names hard-denied/);
  assert.match(failuresOf({ mutableOrganFiles: [{ id: "basic-tools", file: "rsi/runtime/basic-tools.mjs" }] }), /marks basic-tools mutable/);
});

test("a failing selftest process is reported as a failure", () => {
  assert.equal(runSelftest(["-e", "process.exit(1)"]).ok, false);
  assert.equal(runSelftest(["-e", "process.exit(0)"]).ok, true);
});
