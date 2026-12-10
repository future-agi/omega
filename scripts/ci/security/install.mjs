#!/usr/bin/env node
// Install the pinned scanners of scripts/ci/security/tools.lock.json into a private directory.
//
//   node scripts/ci/security/install.mjs --tools <dir> [--only gitleaks,osv-scanner,actionlint,shellcheck,zizmor] [--semgrep]
//   (no --only: every binary tool; --semgrep without --only: Semgrep alone)
//
// Each artifact is downloaded to a temporary file and hashed against the lock's `sha256` before
// anything is extracted; each extracted binary is hashed against `binarySha256`. Binaries land in
// <dir>/bin, never on PATH. --semgrep also builds <dir>/semgrep-venv from the hashed Python lock
// (--require-hashes --only-binary :all: --no-deps, after checking the lock file's own sha256) and
// writes <dir>/semgrep-rules.yaml from the pinned semgrep-rules tarball (sha256-checked) with
// semgrep/select-rules.py. <dir>/tools.json records every installed path and version.
// Exit 0 installed; 1 a digest or a step failed; 2 usage.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LOCK = JSON.parse(readFileSync(join(HERE, "tools.lock.json"), "utf8"));
export const BINARY_TOOLS = Object.keys(LOCK.tools);

export function platformKey(platform = process.platform, arch = process.arch) {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (!os || !cpu) throw new Error(`no scanner pins for ${platform}-${arch}`);
  return `${os}-${cpu}`;
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

async function download(url, expected) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const actual = sha256(buffer);
  if (actual !== expected) throw new Error(`${url} has sha256 ${actual}; the lock says ${expected}`);
  return buffer;
}

/** Install one binary tool; returns { name: path } for each binary it provides. */
export async function installTool(name, toolsDir, key = platformKey()) {
  const entry = LOCK.tools[name];
  const artifact = entry?.artifacts?.[key];
  if (!artifact) throw new Error(`${name} has no ${key} artifact in the lock`);
  const bin = join(toolsDir, "bin");
  const work = join(toolsDir, "work", name);
  mkdirSync(bin, { recursive: true });
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const installed = {};
  if (artifact.files) {
    for (const [binary, file] of Object.entries(artifact.files)) {
      const target = join(bin, binary);
      writeFileSync(target, await download(file.url, file.sha256));
      chmodSync(target, 0o755);
      installed[binary] = target;
    }
  } else {
    const archive = join(work, "artifact.tar.gz");
    writeFileSync(archive, await download(artifact.url, artifact.sha256));
    for (const [binary, inner] of Object.entries(artifact.binaries)) {
      execFileSync("tar", ["-xzf", archive, "-C", work, inner]);
      const actual = sha256(readFileSync(join(work, inner)));
      if (actual !== artifact.binarySha256[binary]) throw new Error(`${name}: ${inner} has sha256 ${actual}; the lock says ${artifact.binarySha256[binary]}`);
      const target = join(bin, binary);
      copyFileSync(join(work, inner), target);
      chmodSync(target, 0o755);
      installed[binary] = target;
    }
  }
  rmSync(work, { recursive: true, force: true });
  return installed;
}

/** Semgrep from the hashed Python lock, and the selected rule set from the pinned rules tarball. */
export async function installSemgrep(toolsDir, python = "python3") {
  const lockFile = join(HERE, LOCK.python.lockFile);
  const lockSha = sha256(readFileSync(lockFile));
  if (lockSha !== LOCK.python.sha256) throw new Error(`${LOCK.python.lockFile} has sha256 ${lockSha}; tools.lock.json says ${LOCK.python.sha256}`);
  const venv = join(toolsDir, "semgrep-venv");
  rmSync(venv, { recursive: true, force: true });
  execFileSync(python, ["-m", "venv", venv], { stdio: "inherit" });
  const py = join(venv, "bin", "python");
  execFileSync(py, ["-m", "pip", "install", "--disable-pip-version-check", "--no-deps", "--require-hashes", "--only-binary", ":all:", "-r", lockFile], { stdio: "inherit" });
  const rules = LOCK.rules["semgrep-rules"];
  const src = join(toolsDir, "work", "semgrep-rules");
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  const tarball = join(src, "rules.tar.gz");
  writeFileSync(tarball, await download(rules.url, rules.sha256));
  execFileSync("tar", ["-xzf", tarball, "-C", src, "--strip-components=1"]);
  const selected = join(toolsDir, "semgrep-rules.yaml");
  execFileSync(py, ["-I", join(HERE, "semgrep", "select-rules.py"), src, selected, join(toolsDir, "semgrep-rules-receipt.json")], { stdio: "inherit" });
  rmSync(src, { recursive: true, force: true });
  const version = execFileSync(join(venv, "bin", "semgrep"), ["--version"], { encoding: "utf8", env: { ...process.env, SEMGREP_SEND_METRICS: "off" } }).trim();
  if (version !== LOCK.python.packages.semgrep.version) throw new Error(`semgrep reports ${version}; the lock pins ${LOCK.python.packages.semgrep.version}`);
  return { semgrep: join(venv, "bin", "semgrep"), semgrepRules: selected, semgrepOwnRules: join(HERE, "semgrep", "omega-rules.yaml") };
}

async function main() {
  const argv = process.argv.slice(2);
  let toolsDir = null;
  let only = null;
  let semgrep = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--tools") toolsDir = resolve(argv[(i += 1)] ?? "");
    else if (argv[i] === "--only") only = (argv[(i += 1)] ?? "").split(",").filter(Boolean);
    else if (argv[i] === "--semgrep") semgrep = true;
    else {
      console.error(`install: unknown argument ${argv[i]}`);
      process.exit(2);
    }
  }
  only ??= semgrep ? [] : BINARY_TOOLS; // --semgrep alone installs Semgrep only
  const unknown = only.filter((name) => !BINARY_TOOLS.includes(name));
  if (!toolsDir || unknown.length > 0) {
    console.error(`install: --tools <dir> is required${unknown.length ? `; unknown tool(s) ${unknown.join(", ")}` : ""}`);
    process.exit(2);
  }
  const recordFile = join(toolsDir, "tools.json");
  const record = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : { platform: platformKey(), paths: {}, versions: {} };
  try {
    for (const name of only) {
      Object.assign(record.paths, await installTool(name, toolsDir));
      record.versions[name] = LOCK.tools[name].version;
      console.log(`install: ${name} ${LOCK.tools[name].version} (sha256 verified)`);
    }
    if (semgrep) {
      Object.assign(record.paths, await installSemgrep(toolsDir));
      record.versions.semgrep = LOCK.python.packages.semgrep.version;
      record.versions["semgrep-rules"] = LOCK.rules["semgrep-rules"].commit;
      console.log(`install: semgrep ${LOCK.python.packages.semgrep.version} and semgrep-rules ${LOCK.rules["semgrep-rules"].commit.slice(0, 8)} (hashes verified)`);
    }
  } catch (error) {
    console.error(`install: ${error.message}`);
    process.exit(1);
  }
  writeFileSync(recordFile, `${JSON.stringify(record, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
