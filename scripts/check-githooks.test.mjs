// The pre-commit hook is documented in CONTRIBUTING, carries no internal
// ticket references, and runs the gitleaks scan when it is enabled.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOK = join(ROOT, ".githooks", "pre-commit");

test("CONTRIBUTING documents enabling the hook and the gitleaks prerequisite", () => {
  const doc = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
  assert.match(doc, /git config core\.hooksPath \.githooks/);
  assert.match(doc, /gitleaks/i);
  assert.match(doc, /OMEGA_SKIP_GITLEAKS=1/);
});

test("CONTRIBUTING's command to enable the hook points Git at .githooks/pre-commit", () => {
  const doc = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
  const command = /Then turn on the repository's Git hooks[^\n]*\n\n(?:<!--[^\n]*-->\n)?```bash\n([^\n]+)\n```/.exec(doc)?.[1];
  assert.equal(command, "git config core.hooksPath .githooks");
  const repo = mkdtempSync(join(tmpdir(), "omega-hookspath-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
    const result = spawnSync("/bin/sh", ["-c", command], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const hook = spawnSync("git", ["rev-parse", "--git-path", "hooks/pre-commit"], { cwd: repo, encoding: "utf8" });
    assert.equal(hook.stdout.trim(), ".githooks/pre-commit");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the hook carries no internal ticket references", () => {
  assert.doesNotMatch(readFileSync(HOOK, "utf8"), /\b(?:OME|TH|FA)-\d+\b/);
});

function runHook({ withGitleaks, gitleaksExit = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-hook-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.name", "Contributor");
    git("config", "user.email", "contributor@contributors.invalid.org");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Resolve sh and git with the caller's PATH, before the hook PATH is narrowed below: on a
    // machine where gitleaks lives in /usr/bin (merged-usr /bin too), those dirs are dropped.
    const shPath = spawnSync("/bin/sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim() || "/bin/sh";
    const gitPath = spawnSync(shPath, ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    symlinkSync(shPath, join(bin, "sh"));
    writeFileSync(join(bin, "git"), `#!/bin/sh\nexec "${gitPath}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    if (withGitleaks) {
      writeFileSync(join(bin, "gitleaks"), `#!/bin/sh\necho "$@" > "${dir}/gitleaks-args"\nexit ${gitleaksExit}\n`);
      chmodSync(join(bin, "gitleaks"), 0o755);
    }
    const env = { HOME: dir, PATH: `${bin}:/usr/bin:/bin`.split(":").filter((p) => p === bin || !hasGitleaks(p)).join(":") };
    const result = spawnSync(shPath, [HOOK], { cwd: repo, env, encoding: "utf8" });
    let args = "";
    try { args = readFileSync(join(dir, "gitleaks-args"), "utf8"); } catch {}
    return { status: result.status, stderr: result.stderr, args };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function hasGitleaks(dir) {
  try { readFileSync(join(dir, "gitleaks")); return true; } catch { return false; }
}

test("the hook runs the staged gitleaks scan and passes a clean commit", () => {
  const r = runHook({ withGitleaks: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.args, /protect --staged/);
});

test("the hook blocks the commit when gitleaks finds a secret", () => {
  const r = runHook({ withGitleaks: true, gitleaksExit: 1 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /potential secrets/);
});

test("without gitleaks the hook refuses and names the install and the bypass", () => {
  const r = runHook({ withGitleaks: false });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gitleaks is not installed/);
  assert.match(r.stderr, /OMEGA_SKIP_GITLEAKS=1/);
});
