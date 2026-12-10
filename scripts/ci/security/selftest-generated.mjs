// The gitleaks self-test checks that need values generated at run time (never committed): the digest
// allowlist in gitleaks.toml admits a digest and nothing else, and gitleaks' own allow paths (an inline
// `gitleaks:allow` comment and a .gitleaksignore file) let nothing through, so baseline.json stays the
// only way a finding passes (fix round 1 of OSS-CI-PUBLIC: both paths had bypassed the baseline).
import { execFileSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitleaks } from "./adapters.mjs";
import { REPO_ROOT } from "./seeds.mjs";

const CONFIG = join(REPO_ROOT, "scripts/ci/security/gitleaks.toml");
const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

/** A fresh AWS access key id: 16 distinct characters, so its entropy never falls under gitleaks' bar. */
export function freshAwsKeyId() {
  const alphabet = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"];
  for (let i = alphabet.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [alphabet[i], alphabet[j]] = [alphabet[j], alphabet[i]];
  }
  return `AKIA${alphabet.slice(0, 16).join("")}`;
}

function inTempDir(prefix, body) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * gitleaks.toml lets a 64-hex digest through in the kit's two bookkeeping files. Prove, with values
 * generated now, that it lets nothing else through there: a random generic token and a random GitHub
 * token in a file at the baseline's path must both be reported, the digest not.
 */
export function allowlistCheck(tools) {
  return inTempDir("omega-allowlist-", (root) => {
    // Letters and digits alternate, so no generated value can contain a word on gitleaks' stopword list.
    const letters = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";
    const random = (length) => Array.from({ length }, (_, i) => (i % 2 ? String(randomInt(10)) : letters[randomInt(letters.length)])).join("");
    mkdirSync(join(root, "scripts/ci/security"), { recursive: true });
    const lines = [`  "key": "gitleaks:x:${randomBytes(32).toString("hex")}",`, `  "api_key": "${random(32)}",`, `  "note": "ghp_${random(36)}"`];
    writeFileSync(join(root, "scripts/ci/security/baseline.json"), `{\n${lines.join("\n")}\n}\n`);
    const reported = gitleaks(tools, { mode: "dir", target: root, config: CONFIG }).map((item) => `${item.rule}@${item.line}`).sort();
    const expected = ["generic-api-key@3", "github-pat@4"];
    return { tool: "gitleaks", seed: "(generated) the digest allowlist admits a digest and nothing else", expected, reported, ok: same(reported, expected) };
  });
}

const git = (cwd, args) => execFileSync("git", ["-c", "user.name=omega-selftest", "-c", "user.email=selftest@invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });

/** gitleaks' own allow paths suppress nothing: an inline marker in a tree or a commit, a .gitleaksignore. */
export function allowPathChecks(tools) {
  const checks = [];
  checks.push(inTempDir("omega-marker-", (root) => {
    writeFileSync(join(root, "a.js"), `const key = "${freshAwsKeyId()}"; // gitleaks:allow\n`);
    const reported = gitleaks(tools, { mode: "dir", target: root, config: CONFIG }).map((item) => `${item.file}:${item.rule}`);
    const expected = ["a.js:aws-access-token"];
    return { tool: "gitleaks", seed: "(generated) a gitleaks:allow comment in a tree hides nothing", expected, reported, ok: same(reported, expected) };
  }));
  checks.push(inTempDir("omega-ignorefile-", (root) => {
    writeFileSync(join(root, "a.js"), `const key = "${freshAwsKeyId()}";\n`);
    writeFileSync(join(root, ".gitleaksignore"), `${join(root, "a.js")}:aws-access-token:1\na.js:aws-access-token:1\n`);
    let reported;
    try {
      reported = gitleaks(tools, { mode: "dir", target: root, config: CONFIG }).map((item) => `${item.file}:${item.rule}`);
    } catch (error) {
      reported = /would make gitleaks skip findings/.test(error.message) ? ["refused"] : [`error: ${error.message}`];
    }
    return { tool: "gitleaks", seed: "(generated) a tree with a .gitleaksignore at its root is refused", expected: ["refused"], reported, ok: same(reported, ["refused"]) };
  }));
  checks.push(inTempDir("omega-history-", (root) => {
    git(root, ["init", "-q"]);
    writeFileSync(join(root, "plain.js"), `const key = "${freshAwsKeyId()}";\n`);
    writeFileSync(join(root, "marked.js"), `const key = "${freshAwsKeyId()}"; // gitleaks:allow\n`);
    git(root, ["add", "plain.js", "marked.js"]);
    git(root, ["commit", "-q", "-m", "add two keys"]);
    const first = git(root, ["rev-parse", "HEAD"]).trim();
    writeFileSync(join(root, ".gitleaksignore"), `${first}:plain.js:aws-access-token:1\n${first}:marked.js:aws-access-token:1\n`);
    git(root, ["add", ".gitleaksignore"]);
    git(root, ["commit", "-q", "-m", "try to ignore them"]);
    const reported = gitleaks(tools, { mode: "git", target: root, config: CONFIG }).map((item) => `${item.file}:${item.rule}`);
    const expected = ["marked.js:aws-access-token", "plain.js:aws-access-token"];
    return { tool: "gitleaks", seed: "(generated) in history, neither a gitleaks:allow comment nor a committed .gitleaksignore hides a key", expected, reported, ok: same(reported, expected) };
  }));
  return checks;
}
