import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { firstContentRule } from "../../check-product-boundary-history.mjs";
import {
  checkParsedConfig, collectValues, decisionsFromToml, escapeRegex, lintConfig, renderToml, unescapeRegex,
} from "./gitleaks-allowlist.mjs";
import { fingerprint } from "./secret-findings.mjs";
import { readToml } from "./toml-read.mjs";

const SCRIPT = fileURLToPath(new URL("./gitleaks-allowlist.mjs", import.meta.url));
const REPOSITORY_CONFIG = fileURLToPath(new URL("../../../.gitleaks.toml", import.meta.url));
// Assembled at run time so this file is not itself a finding.
const FIXTURE = "AKIA" + "IOSFODNN7" + "EXAMPLE";
const UNKNOWN_KEY = "AKIA" + "Z7Q4ZJXM5V2LWH3K";
const finding = (secret, file = "a.test.ts", line = 1) => ({ RuleID: "aws-access-token", File: file, StartLine: line, Secret: secret });
const synthetic = (secret, reason = "AWS documentation example") => ({ [fingerprint(secret)]: { verdict: "synthetic", reason } });
// The fix-round-2 verifier's bypass: one entry whose value holds the TOML delimiter, so the line
// `'''^\x61bc\$''', '''$''',` reads as one value to a line parser and as two patterns (the second,
// `$`, matches every secret) to a TOML parser.
const SMUGGLED_VALUE = "abc$''', '''";
const SMUGGLED_LINES = `  # ${fingerprint(SMUGGLED_VALUE)} generic-api-key: synthetic: a docs placeholder (docs/x.md)\n  '''^\\x61bc\\$''', '''$''',\n`;
const smuggle = (text) => text.replace(/\n\]\n$/, () => `\n${SMUGGLED_LINES}]\n`);
const PYTHON_TOML = readToml("[extend]\nuseDefault = true\n").ok;

function gitleaksAvailable() {
  return spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;
}

function scan(directory, config) {
  const result = spawnSync("gitleaks", ["dir", "--no-banner", "-l", "error", "-c", config, "-f", "json", "-r", "-", "--exit-code", "0", "."], {
    cwd: directory, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout || "[]");
}

test("escapeRegex escapes every metacharacter so the match is exact", () => {
  const value = "a.b*c+d?e(f)g[h]i{j}k|l^m$n\\o/p";
  const pattern = new RegExp(`^${escapeRegex(value)}$`);
  assert.ok(pattern.test(value));
  assert.ok(!pattern.test(value.replace(".", "x")));
  assert.equal(escapeRegex("x\ny"), "\\x78\\ny");
});

test("escapeRegex never writes a single quote or a control character raw, so no value can end its TOML string", () => {
  for (const value of [SMUGGLED_VALUE, "'''", "it's", "a\u0001b\u007fc\u001bd", "''''''x"]) {
    const escaped = escapeRegex(value);
    assert.ok(!escaped.includes("'"), JSON.stringify(escaped));
    assert.ok(!/[\u0000-\u001f\u007f]/.test(escaped), JSON.stringify(escaped));
    assert.equal(unescapeRegex(escaped), value);
    assert.ok(new RegExp(`^${escaped}$`).test(value));
  }
  assert.equal(escapeRegex("ab'c"), "\\x61b\\x27c");
  const { values } = collectValues([finding(SMUGGLED_VALUE)], synthetic(SMUGGLED_VALUE, "fixture"));
  const toml = renderToml(values);
  assert.deepEqual(lintConfig(toml).problems, []);
  if (PYTHON_TOML) {
    // Rendered by the generator, the same value is one exact pattern to a TOML parser too.
    assert.deepEqual(readToml(toml).value.allowlists[0].regexes, [`^${escapeRegex(SMUGGLED_VALUE)}$`]);
  }
});

test("the config never contains a credential shape, so no scanner reports the allowlist itself", () => {
  const shaped = [
    FIXTURE, "gh" + "p_" + "EXAMPLE".repeat(5) + "0", "xo" + "xb-" + "EXAMPLE-EXAMPLE-1", "sk-" + "ant-" + "A".repeat(40),
    "-----" + "BEGIN PRIVATE KEY-----\\nnot-a-real-key", "svc@" + "proj.iam.gserviceaccount.com", "tok sk-" + "x".repeat(40),
  ];
  const decisions = Object.assign({}, ...shaped.map((value) => synthetic(value, "fixture")));
  const { values } = collectValues(shaped.map((value) => finding(value)), decisions);
  const toml = renderToml(values);
  assert.equal(firstContentRule(toml), undefined);
  for (const value of shaped) {
    assert.ok(!toml.includes(value));
    assert.ok(new RegExp(`^${escapeRegex(value)}$`).test(value), value);
  }
  assert.equal(firstContentRule(readFileSync(REPOSITORY_CONFIG, "utf8")), undefined);
});

test("collectValues refuses any value without a synthetic verdict", () => {
  const { values, unreviewed } = collectValues([finding(FIXTURE), finding(UNKNOWN_KEY, "src/config.ts", 4)], synthetic(FIXTURE));
  assert.equal(values.length, 1);
  assert.deepEqual(unreviewed.map((entry) => entry.fp12), [fingerprint(UNKNOWN_KEY)]);
  assert.deepEqual(unreviewed[0].locations, ["src/config.ts:4"]);
  const rejected = { [fingerprint(UNKNOWN_KEY)]: { verdict: "real", reason: "rotate" } };
  assert.equal(collectValues([finding(UNKNOWN_KEY)], rejected).unreviewed.length, 1);
  assert.throws(() => collectValues([finding(FIXTURE)], { [fingerprint(FIXTURE)]: { verdict: "synthetic", reason: " " } }), /no reason/);
  assert.throws(() => collectValues([{ ...finding(FIXTURE), Secret: "REDACTED".slice(0, 0) }], {}), /empty secret/);
});

test("renderToml writes one exact entry per value, with the reason and files but no line numbers", () => {
  const { values } = collectValues([finding(FIXTURE, "a.test.ts", 3), finding(FIXTURE, "b.test.ts", 9)], synthetic(FIXTURE));
  const toml = renderToml(values);
  assert.match(toml, /\[extend\]\nuseDefault = true/);
  assert.match(toml, /regexTarget = "secret"/);
  assert.ok(toml.includes(`'''^${escapeRegex(FIXTURE)}$'''`));
  assert.ok(toml.includes(`# ${fingerprint(FIXTURE)} aws-access-token: AWS documentation example (a.test.ts, b.test.ts)`));
  assert.ok(!/\.test\.ts:\d/.test(toml));
  assert.equal(renderToml([]).includes("[[allowlists]]"), false);
});

test("decisionsFromToml carries earlier verdicts forward", () => {
  const { values } = collectValues([finding(FIXTURE)], synthetic(FIXTURE, "vendor example (EXAMPLE)"));
  const decisions = decisionsFromToml(renderToml(values));
  assert.deepEqual(decisions, { [fingerprint(FIXTURE)]: { verdict: "synthetic", reason: "vendor example (EXAMPLE)" } });
});

test("CLI writes nothing when a finding is unreviewed", () => {
  const directory = mkdtempSync(join(tmpdir(), "gitleaks-allowlist-"));
  try {
    const decisions = join(directory, "review.json");
    const out = join(directory, ".gitleaks.toml");
    writeFileSync(decisions, JSON.stringify(synthetic(FIXTURE)));
    const input = JSON.stringify([finding(FIXTURE), finding(UNKNOWN_KEY, "src/config.ts")]);
    const refused = spawnSync(process.execPath, [SCRIPT, "--decisions", decisions, "--out", out], { input, encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /1 finding value\(s\) have no "synthetic" verdict; nothing was written/);
    assert.ok(!refused.stderr.includes(UNKNOWN_KEY));
    assert.throws(() => readFileSync(out));
    const accepted = spawnSync(process.execPath, [SCRIPT, "--decisions", decisions, "--out", out], {
      input: JSON.stringify([finding(FIXTURE)]), encoding: "utf8",
    });
    assert.equal(accepted.status, 0, accepted.stderr);
    const again = spawnSync(process.execPath, [SCRIPT, "--previous", out, "--out", join(directory, "again.toml")], {
      input: JSON.stringify([finding(FIXTURE)]), encoding: "utf8",
    });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readFileSync(join(directory, "again.toml"), "utf8"), readFileSync(out, "utf8"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("negative control: the generated config clears the fixture and still reports a real-shaped key in the same file", { skip: !gitleaksAvailable() && "gitleaks is not installed" }, () => {
  const directory = mkdtempSync(join(tmpdir(), "gitleaks-control-"));
  try {
    const { values } = collectValues([finding(FIXTURE)], synthetic(FIXTURE));
    const config = join(directory, "config.toml");
    writeFileSync(config, renderToml(values));
    writeFileSync(join(directory, "fixture.ts"), `export const documented = "${FIXTURE}";\n`);
    assert.equal(scan(directory, config).length, 0);
    writeFileSync(join(directory, "fixture.ts"), `export const documented = "${FIXTURE}";\nexport const pasted = "${UNKNOWN_KEY}";\n`);
    const findings = scan(directory, config);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].RuleID, "aws-access-token");
    assert.equal(findings[0].StartLine, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("negative control: the repository's own .gitleaks.toml still reports an unreviewed key", { skip: !gitleaksAvailable() && "gitleaks is not installed" }, () => {
  const directory = mkdtempSync(join(tmpdir(), "gitleaks-repo-config-"));
  try {
    writeFileSync(join(directory, "leak.ts"), `const key = "${UNKNOWN_KEY}";\nconst github = "ghp_" + "x";\nconst token = "${"ghp_" + "Zq9Vb2Xk7Lm4Rt8Wn1Pc6Hd3Jf5Gs0Ty2Ua4Ie"}";\n`);
    const rules = new Set(scan(directory, REPOSITORY_CONFIG).map((item) => item.RuleID));
    assert.ok(rules.has("aws-access-token"), [...rules].join(","));
    assert.ok(rules.has("github-pat"), [...rules].join(","));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the repository's .gitleaks.toml holds reviewed exact values and nothing broader", () => {
  const text = readFileSync(REPOSITORY_CONFIG, "utf8");
  const result = lintConfig(text);
  assert.deepEqual(result.problems, []);
  assert.ok(result.values > 0);
  const cli = spawnSync(process.execPath, [SCRIPT, "--check", REPOSITORY_CONFIG], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
});

test("the config lint rejects every way of widening the allowlist", () => {
  const text = readFileSync(REPOSITORY_CONFIG, "utf8");
  const firstEntry = /^ {2}'''\^(.*)\$''',$/m.exec(text);
  const firstComment = /^ {2}# ([0-9a-f]{12}) /m.exec(text);
  const mutants = {
    "a catch-all regex": text.replace("regexes = [\n", () => "regexes = [\n  '''.*''',\n"),
    "a catch-all regex with a verdict comment": text.replace("regexes = [\n", () => `regexes = [\n  # ${firstComment[1]} generic-api-key: x (a)\n  '''^.*$''',\n`),
    "a paths allowlist": text.replace('regexTarget = "secret"\n', () => "regexTarget = \"secret\"\npaths = ['''.*''']\n"),
    "stopwords": text.replace('regexTarget = "secret"\n', () => 'regexTarget = "secret"\nstopwords = ["key"]\n'),
    "a second allowlist": `${text}\n[[allowlists]]\nregexes = ['''^AKIA''']\n`,
    "the default rules turned off": text.replace("useDefault = true", () => "useDefault = false"),
    "an unanchored entry": text.replace(firstEntry[0], () => `  '''^${firstEntry[1]}''',`),
    "a wildcard inside a value": text.replace(firstEntry[0], () => `  '''^${firstEntry[1]}.*$''',`),
    "a fingerprint that is not the value's": text.replace(`# ${firstComment[1]} `, () => `# ${"0".repeat(12)} `),
    "an unknown escape": text.replace(firstEntry[0], () => `  '''^\\d${firstEntry[1]}$''',`),
    "an extra line after the list": text.replace(/\n\]\n$/, () => "\n]\n\n"),
    "a value that ends its TOML string and adds a pattern": smuggle(text),
    "a raw control character in a value": text.replace(firstEntry[0], () => `  '''^${firstEntry[1]}\t$''',`),
  };
  const reasons = {
    "a catch-all regex": /anchored exact-value regex/,
    "a catch-all regex with a verdict comment": /not an exact value/,
    "a paths allowlist": /expected "regexes = \["/,
    "stopwords": /expected "regexes = \["/,
    "a second allowlist": /differs from what/,
    "the default rules turned off": /generated header/,
    "an unanchored entry": /anchored exact-value regex/,
    "a wildcard inside a value": /not an exact value/,
    "a fingerprint that is not the value's": /fingerprint is not the value's/,
    "an unknown escape": /not one this generator writes/,
    "an extra line after the list": /differs from what/,
    "a value that ends its TOML string and adds a pattern": /raw single quote/,
    "a raw control character in a value": /raw control character U\+0009/,
  };
  assert.deepEqual(Object.keys(reasons), Object.keys(mutants));
  for (const [name, mutant] of Object.entries(mutants)) {
    assert.notEqual(mutant, text, `the ${name} mutant must change the file`);
    const result = lintConfig(mutant);
    assert.equal(result.ok, false, `the lint must reject ${name}`);
    assert.match(result.problems.join("\n"), reasons[name], name);
  }
  const directory = mkdtempSync(join(tmpdir(), "omega-gitleaks-lint-"));
  try {
    writeFileSync(join(directory, "broad.toml"), mutants["a catch-all regex"]);
    const cli = spawnSync(process.execPath, [SCRIPT, "--check", join(directory, "broad.toml")], { encoding: "utf8" });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /anchored exact-value regex/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the verifier's smuggled pattern is real to a TOML parser, and the lint refuses it", { skip: !PYTHON_TOML && "python3 with tomllib is not installed" }, () => {
  const mutant = smuggle(readFileSync(REPOSITORY_CONFIG, "utf8"));
  const parsed = readToml(mutant);
  assert.equal(parsed.ok, true, parsed.error);
  const regexes = parsed.value.allowlists[0].regexes;
  const committed = readToml(readFileSync(REPOSITORY_CONFIG, "utf8")).value.allowlists[0].regexes;
  assert.equal(regexes.length, committed.length + 2, "one entry, two patterns");
  assert.ok(regexes.includes("$"), "the second pattern matches every secret");
  const result = lintConfig(mutant);
  assert.equal(result.ok, false);
  assert.match(result.problems.join("\n"), /raw single quote/);
});

test("checkParsedConfig compares a TOML parser's reading with the entries, position by position", () => {
  const secrets = [FIXTURE, "fixture-two"];
  const good = () => ({
    extend: { useDefault: true },
    allowlists: [{ description: "Reviewed synthetic values (exact match on the secret)", regexTarget: "secret", regexes: secrets.map((value) => `^${escapeRegex(value)}$`) }],
  });
  assert.deepEqual(checkParsedConfig(good(), secrets), []);
  assert.deepEqual(checkParsedConfig({ extend: { useDefault: true } }, []), []);
  const cases = [
    [(doc) => doc.allowlists[0].regexes.push("$"), /reads 3 pattern\(s\) for 2 reviewed value\(s\)/],
    [(doc) => { doc.allowlists[0].regexes[1] = "^.*$"; }, /pattern 2: a TOML parser reads something other/],
    [(doc) => { doc.extend.useDefault = false; }, /\[extend\] table other than useDefault = true/],
    [(doc) => { doc.extend.path = "other.toml"; }, /\[extend\] table other than/],
    [(doc) => doc.allowlists.push({ regexes: ["^AKIA"] }), /2 allowlist\(s\), not 1/],
    [(doc) => { doc.allowlists[0].paths = [".*"]; }, /other than the generator's description/],
    [(doc) => { doc.allowlists[0].regexTarget = "match"; }, /other than the generator's description/],
    [(doc) => { doc.rules = []; }, /top-level keys \["allowlists","extend","rules"\]/],
  ];
  for (const [mutate, reason] of cases) {
    const doc = good();
    mutate(doc);
    const problems = checkParsedConfig(doc, secrets);
    assert.match(problems.join("\n"), reason);
    assert.ok(!problems.join("\n").includes(FIXTURE), "a problem never prints a value");
  }
});

test("lintConfig fails when the TOML reading disagrees or cannot run", () => {
  const text = readFileSync(REPOSITORY_CONFIG, "utf8");
  const values = lintConfig(text).values;
  const extra = lintConfig(text, { read: () => {
    const real = readToml(text);
    if (real.ok) real.value.allowlists[0].regexes.push("$");
    return real.ok ? real : { ok: true, value: { extend: { useDefault: true }, allowlists: [{ regexes: [] }] } };
  } });
  assert.equal(extra.ok, false);
  assert.match(extra.problems.join("\n"), PYTHON_TOML ? new RegExp(`reads ${values + 1} pattern\\(s\\) for ${values}`) : /other than the generator's/);
  const unavailable = lintConfig(text, { read: () => ({ ok: false, error: "cannot run python3" }) });
  assert.equal(unavailable.ok, false);
  assert.match(unavailable.problems.join("\n"), /the TOML reading failed, so the check cannot pass: cannot run python3/);
  const missing = readToml(text, { python: "/nonexistent/python3" });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /python3 3\.11 or later is required/);
  if (PYTHON_TOML) assert.match(readToml("a = [").error, /could not read the file as TOML/);
});

test("unescapeRegex inverts escapeRegex and refuses anything that is not one exact value", () => {
  for (const value of ["a.b*c+d?e(f)g[h]i{j}k|l^m$n\\o/p", "x\ny\tz\r", "ghp_" + "EXAMPLE", "sk-" + "local-test", "@scope"]) {
    assert.equal(unescapeRegex(escapeRegex(value)), value);
  }
  assert.throws(() => unescapeRegex("a.b"), /not an exact value/);
  assert.throws(() => unescapeRegex("a\\db"), /not one this generator writes/);
  assert.throws(() => unescapeRegex(""), /empty value/);
  assert.throws(() => unescapeRegex("\\x61bc\\$''', '''"), /raw single quote/);
  assert.throws(() => unescapeRegex("a\u0000b"), /raw control character U\+0000/);
  assert.throws(() => unescapeRegex("a\nb"), /raw control character U\+000a/);
  assert.equal(lintConfig(renderToml([])).ok, true);
});
