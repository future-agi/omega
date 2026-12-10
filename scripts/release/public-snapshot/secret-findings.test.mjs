import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  classifyFinding, dedupe, describeShape, fingerprint, keyNameBefore, maskContext, normalizeGitleaks,
  normalizeReport, normalizeTrufflehog, parseArgs, summarize,
} from "./secret-findings.mjs";

const SCRIPT = fileURLToPath(new URL("./secret-findings.mjs", import.meta.url));
// Built by concatenation so this test file is not itself a finding.
const REALISH = "AKIA" + "Z7Q4ZJXM5V2LWH3K";
const LONG_VALUE = "Zq9" + "Vb2Xk7Lm4Rt8Wn1Pc6Hd3";

test("fingerprint is the first 12 hex digits of SHA-256", () => {
  assert.equal(fingerprint("abc"), "ba7816bf8f01");
  assert.match(fingerprint(REALISH), /^[0-9a-f]{12}$/);
  assert.equal(fingerprint(""), fingerprint(undefined));
});

test("classifyFinding: markers first, then test paths, else needs-review", () => {
  assert.equal(classifyFinding({ secret: "AKIAIOSFODNN7" + "EXAMPLE", file: "src/a.ts" }), "marked-fixture");
  assert.equal(classifyFinding({ secret: "sk-LEAK" + "CANARY-1", file: "src/a.ts" }), "marked-fixture");
  assert.equal(classifyFinding({ secret: REALISH, file: "src/a.test.ts" }), "test-path");
  assert.equal(classifyFinding({ secret: REALISH, file: "pkg/test/fixtures/x.json" }), "test-path");
  assert.equal(classifyFinding({ secret: REALISH, file: "src/config.ts" }), "needs-review");
});

test("maskContext never prints the value, and masks any other long token", () => {
  const line = `const key = "${REALISH}"; const other = "${LONG_VALUE}";`;
  const masked = maskContext(line, [REALISH]);
  assert.ok(!masked.includes(REALISH));
  assert.ok(!masked.includes(LONG_VALUE));
  assert.match(masked, new RegExp(`<secret:${fingerprint(REALISH)}>`));
  assert.match(masked, /<masked:\d+>/);
});

test("describeShape and keyNameBefore give triage metadata without the value", () => {
  assert.deepEqual(describeShape("deadbeef"), { kind: "hex", length: 8, entropy: 2.2 });
  assert.equal(describeShape("docusign-envelope-42").kind, "words");
  assert.equal(describeShape(REALISH).kind, "mixed");
  assert.equal(keyNameBefore(`  "dedupeKey": "${REALISH}"`, REALISH), "dedupeKey");
  assert.equal(keyNameBefore(`apiKey = '${REALISH}'`, REALISH), "apiKey");
  assert.equal(keyNameBefore(REALISH, REALISH), null);
});

test("normalizeGitleaks keeps rule, file, line, commit and fingerprint only", () => {
  const [finding] = normalizeGitleaks([{
    RuleID: "aws-access-token", File: "src/a.ts", StartLine: 7, Commit: "0123456789abcdef0123456789abcdef01234567",
    Secret: REALISH, Match: `key=${REALISH}`, Line: `key=${REALISH}`,
  }]);
  assert.equal(finding.rule, "aws-access-token");
  assert.equal(finding.line, 7);
  assert.equal(finding.commit, "0123456789ab");
  assert.equal(finding.fp12, fingerprint(REALISH));
  assert.ok(!JSON.stringify(finding).includes(REALISH));
  assert.throws(() => normalizeGitleaks({}), /JSON array/);
});

test("normalizeTrufflehog reads JSON lines, marks verified values, skips log lines", () => {
  const lines = [
    '{"level":"info-0","msg":"running source"}',
    JSON.stringify({
      DetectorName: "AWS", Verified: true, Raw: REALISH, Redacted: "AKIA****",
      SourceMetadata: { Data: { Git: { file: "a.ts", line: 3, commit: "abcdefabcdef1234" } } },
    }),
    JSON.stringify({ DetectorName: "URI", Verified: false, VerificationError: "dns", Raw: "https://u:p@h.test",
      SourceMetadata: { Data: { Filesystem: { file: "/x/b.md", line: 9 } } } }),
    "not json",
  ].join("\n");
  const findings = normalizeTrufflehog(lines);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].class, "verified-live");
  assert.equal(findings[0].commit, "abcdefabcdef");
  assert.equal(findings[1].verificationError, true);
  assert.equal(findings[1].file, "/x/b.md");
  assert.ok(!JSON.stringify(findings).includes(REALISH));
});

test("dedupe and summarize group by value", () => {
  const base = { tool: "gitleaks", rule: "r", file: "a", line: 1, commit: "c1", fp12: "aaaaaaaaaaaa", class: "test-path" };
  const findings = dedupe([base, { ...base }, { ...base, commit: "c2" }, { ...base, fp12: "bbbbbbbbbbbb", class: "needs-review" }]);
  assert.equal(findings.length, 3);
  const summary = summarize(findings);
  assert.equal(summary.findingCount, 3);
  assert.equal(summary.distinctValues, 2);
  assert.deepEqual(summary.byClass, { "needs-review": 1, "test-path": 1 });
  assert.equal(summary.values.find((value) => value.fp12 === "aaaaaaaaaaaa").commits, 2);
});

test("an empty gitleaks report is zero findings, not an error", () => {
  assert.deepEqual(normalizeReport("gitleaks", ""), []);
  assert.deepEqual(normalizeReport("gitleaks", "[]"), []);
});

test("parseArgs refuses unknown tools and flags", () => {
  assert.throws(() => parseArgs(["--tool", "other"]), /gitleaks or trufflehog/);
  assert.throws(() => parseArgs(["--tool", "gitleaks", "--bogus"]), /unknown argument/);
  assert.throws(() => parseArgs(["--tool"]), /needs a value/);
});

test("CLI: the written report and stdout never contain the value", () => {
  const directory = mkdtempSync(join(tmpdir(), "secret-findings-"));
  try {
    const out = join(directory, "findings.json");
    const report = JSON.stringify([{ RuleID: "aws-access-token", File: "src/a.ts", StartLine: 1, Secret: REALISH, Match: REALISH, Line: REALISH }]);
    const result = spawnSync(process.execPath, [SCRIPT, "--tool", "gitleaks", "--out", out], { input: report, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1 finding\(s\), 1 distinct value\(s\): needs-review 1/);
    const written = readFileSync(out, "utf8");
    assert.ok(!written.includes(REALISH));
    assert.ok(!result.stdout.includes(REALISH));
    const bad = spawnSync(process.execPath, [SCRIPT, "--tool", "gitleaks"], { input: "{not json", encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /failed closed/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
