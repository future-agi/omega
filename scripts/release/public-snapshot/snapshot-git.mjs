// Git plumbing for building a source snapshot whose tree and commit hashes are reproducible.
//
// Every command runs with the machine's global and system git config switched off, with no hooks
// and with a fixed identity, so a rebuild on another machine (or by another person) produces the
// same objects. Nothing here talks to a remote: there is no push, no remote add and no fetch from
// anything but a local path.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SNAPSHOT_IDENTITY = Object.freeze({ name: "Future AGI", email: "oss@futureagi.com" });

const INHERITED_GIT_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
];

let emptyHooksDirectory = null;

// An empty directory as `core.hooksPath`, so no hook (the machine's or the tree's) runs. It is
// removed when the process exits.
function hooksDirectory() {
  if (!emptyHooksDirectory) {
    emptyHooksDirectory = mkdtempSync(join(tmpdir(), "omega-snapshot-hooks-"));
    const created = emptyHooksDirectory;
    process.once("exit", () => rmSync(created, { recursive: true, force: true }));
  }
  return emptyHooksDirectory;
}

export function isolatedGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of INHERITED_GIT_VARIABLES) delete env[name];
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    TZ: "UTC",
    ...extra,
  };
}

// No background maintenance: a `git fetch` otherwise starts a detached `gc --auto`, which packs and
// deletes loose objects while a later command (fsck, a scanner) is still reading them.
function baseArgs() {
  return [
    "-c", `core.hooksPath=${hooksDirectory()}`, "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false",
    "-c", "gc.auto=0", "-c", "gc.autoDetach=false", "-c", "maintenance.auto=false",
  ];
}

export function git(args, { cwd, env = {}, input, binary = false } = {}) {
  const result = spawnSync("git", [...baseArgs(), ...args], {
    cwd,
    env: isolatedGitEnv(env),
    input,
    encoding: binary ? null : "utf8",
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : String(result.stderr ?? "");
    throw new Error(`git ${args.join(" ")} exited ${String(result.status)}: ${stderr.trim()}`);
  }
  return binary ? result.stdout : String(result.stdout).replace(/\n$/, "");
}

export function resolveCommit(repository, ref) {
  return git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repository });
}

export function treeOf(repository, ref) {
  return git(["rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`], { cwd: repository });
}

// git's strict ISO date (%cI) spells a UTC offset "Z" in newer releases (2.49 on macOS) and "+00:00" in
// older ones (2.43 on the Linux rig). Both name the same instant and offset; the receipt always says
// "Z", so it does not depend on which git built the snapshot. Any other offset is kept as git printed it.
export function canonicalIsoDate(value) {
  return String(value).replace(/\+00:00$/, "Z");
}

export function committerDate(repository, ref) {
  return canonicalIsoDate(git(["log", "-1", "--format=%cI", "--end-of-options", ref], { cwd: repository }));
}

export function attributesThatChangeArchives(repository, ref) {
  const files = git(["ls-tree", "-r", "--name-only", "--end-of-options", ref], { cwd: repository })
    .split("\n")
    .filter((path) => path === ".gitattributes" || path.endsWith("/.gitattributes"));
  const offending = [];
  for (const path of files) {
    const text = git(["show", `${ref}:${path}`], { cwd: repository });
    if (/\bexport-(?:ignore|subst)\b/.test(text)) offending.push(path);
  }
  return offending;
}

// `git archive <ref> | tar -x -C <directory>`, streamed so a large tree never sits in memory.
export function exportTree(repository, ref, directory) {
  mkdirSync(directory, { recursive: true });
  return new Promise((resolvePromise, reject) => {
    const archive = spawn("git", [...baseArgs(), "archive", "--format=tar", "--end-of-options", ref], {
      cwd: repository,
      env: isolatedGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tar = spawn("tar", ["-xf", "-", "-C", directory], { stdio: ["pipe", "ignore", "pipe"] });
    let archiveError = "";
    let tarError = "";
    archive.stderr.on("data", (chunk) => { archiveError += chunk; });
    tar.stderr.on("data", (chunk) => { tarError += chunk; });
    archive.stdout.pipe(tar.stdin);
    let pending = 2;
    let failure = null;
    const finish = (name, code, stderr) => {
      if (code !== 0 && !failure) failure = new Error(`${name} exited ${String(code)}: ${stderr.trim()}`);
      pending -= 1;
      if (pending === 0) (failure ? reject(failure) : resolvePromise());
    };
    archive.on("error", reject);
    tar.on("error", reject);
    archive.on("close", (code) => finish("git archive", code, archiveError));
    tar.on("close", (code) => finish("tar", code, tarError));
  });
}

export function assertEmptyDirectory(directory) {
  let entries = [];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  if (entries.length > 0) throw new Error(`${directory} is not empty; the snapshot is built only into a new, empty directory`);
}

export function initRepository(directory, { branch = "main" } = {}) {
  mkdirSync(directory, { recursive: true });
  git(["init", "-q", "--template=", "-b", branch], { cwd: directory });
  for (const [key, value] of [
    ["user.name", SNAPSHOT_IDENTITY.name],
    ["user.email", SNAPSHOT_IDENTITY.email],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
    ["core.autocrlf", "false"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
  ]) {
    git(["config", "--local", key, value], { cwd: directory });
  }
}

// Stages every file in the working tree, ignored or not: the export is the tree, and `.gitignore`
// rules must not silently drop a tracked file that happens to match them.
export function stageAll(directory) {
  git(["add", "-A", "-f", "--", "."], { cwd: directory });
  return git(["write-tree"], { cwd: directory });
}

export function commitTree(directory, tree, { message, date, parents = [] }) {
  if (!message || !message.trim()) throw new Error("a snapshot commit needs a message");
  if (!date) throw new Error("a snapshot commit needs a fixed date, or its hash is not reproducible");
  const args = ["commit-tree", tree];
  for (const parent of parents) args.push("-p", parent);
  args.push("-F", "-");
  return git(args, {
    cwd: directory,
    input: message.endsWith("\n") ? message : `${message}\n`,
    env: {
      GIT_AUTHOR_NAME: SNAPSHOT_IDENTITY.name,
      GIT_AUTHOR_EMAIL: SNAPSHOT_IDENTITY.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: SNAPSHOT_IDENTITY.name,
      GIT_COMMITTER_EMAIL: SNAPSHOT_IDENTITY.email,
      GIT_COMMITTER_DATE: date,
    },
  });
}

export function setRef(directory, ref, sha) {
  git(["update-ref", ref, sha], { cwd: directory });
}

export function fetchLocalRef(directory, fromRepository, ref) {
  git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", fromRepository, `+${ref}:${ref}`], { cwd: directory });
}

export function repositoryFacts(directory) {
  const refs = Object.fromEntries(
    git(["for-each-ref", "--format=%(refname) %(objectname)"], { cwd: directory })
      .split("\n").filter(Boolean).map((line) => line.split(" ")),
  );
  const commits = git(["rev-list", "--all"], { cwd: directory }).split("\n").filter(Boolean);
  const roots = git(["rev-list", "--all", "--max-parents=0"], { cwd: directory }).split("\n").filter(Boolean);
  const identities = [...new Set(
    git(["log", "--all", "--format=%an <%ae>%n%cn <%ce>"], { cwd: directory }).split("\n").filter(Boolean),
  )].sort();
  const remotes = git(["remote"], { cwd: directory }).split("\n").filter(Boolean);
  const unreachable = git(["fsck", "--unreachable", "--no-reflogs", "--no-progress"], { cwd: directory })
    .split("\n").filter((line) => line.startsWith("unreachable"));
  const status = git(["status", "--porcelain", "--untracked-files=all", "--ignored"], { cwd: directory })
    .split("\n").filter(Boolean);
  return { refs, commitCount: commits.length, roots, identities, remotes, unreachable, status };
}

// Packs every object in the foreground, then checks the result object by object.
export function packAndVerify(directory) {
  git(["repack", "-a", "-d", "-q"], { cwd: directory });
  git(["fsck", "--strict", "--no-progress", "--no-dangling"], { cwd: directory });
}

export function removeDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
}
