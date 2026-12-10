// source-touched-paths - the source-path firewall's input: the paths git itself says a proposal touches.
//
// The firewall (source-path-firewall.mjs) decides by path, so the paths it judges must be the ones git writes, not the
// ones a hand-written parser finds in the patch headers. git accepts header forms such a parser can miss (a C-quoted
// name such as `--- "a/<path>"` is one), and then `git apply` edits a file the parser never named. So at every stage
// (proposal and its dry run, submission, autopilot selection, promote gate) the firewall decides on the UNION of:
//   (a) the patch as git parses it. `git apply --numstat -z` names each file's post-image path; the same parse
//       reversed, `git apply -R --numstat -z`, names the pre-image path (numstat prints one name per file, so a
//       rename or copy needs both). `git apply --summary` is kept as evidence of renames, copies and mode changes.
//       These modes only parse: they read and write no file, so running them in the repository that holds the base
//       gives the same answer as running them in a checkout of it;
//   (b) where a candidate commit exists, `git diff --name-only -z --no-renames <base>..<candidate>` (both sides of a
//       rename count). A dry run has no commit; it uses the applied tree (`git diff --cached ... <base>` after
//       `git add --all`), which is what the commit would contain.
// The header list and the proposer's touchedFiles hint stay in the set as extra checks only, never as its only source.
// A patch git refuses to parse is refused, and so is a path git reports that is not a canonical repo-relative path.
// Paths are judged exactly as git reports them, with no prefix or quote stripping.
// This file decides what the firewall sees, so the firewall lists it as operator-only.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hardDeniedSourceFiles } from "./source-path-firewall.mjs";

export const SOURCE_TOUCHED_PATHS_PROTOCOL = "omega-source-touched-paths/v0";

const COMMIT_ID = /^[0-9a-f]{7,64}$/i;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

function unique(list) {
  return [...new Set(list)];
}

function gitError(e) {
  return String((e && e.stderr && String(e.stderr).trim()) || (e && e.message) || e).replace(/\s+/g, " ").slice(0, 600);
}

function runGit({ cwd = "", gitDir = "" } = {}, args = [], { input, timeoutMs = 120000 } = {}) {
  if (!cwd && !gitDir) throw new Error("a repository (cwd or gitDir) is required");
  const where = gitDir ? ["--git-dir", String(gitDir)] : ["-C", String(cwd)];
  return execFileSync("git", [...where, ...args], {
    input,
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Why a path git reported is not a canonical repo-relative path, or null when it is one. */
export function nonCanonicalPathReason(path) {
  if (typeof path !== "string" || !path) return "empty path";
  if (path !== path.trim()) return "leading or trailing whitespace";
  if (/[\u0000-\u001f\u007f]/.test(path)) return "control character";
  if (path.includes("\\")) return "backslash";
  if (path.startsWith("/")) return "absolute path";
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return "empty, '.' or '..' segment";
  return null;
}

function decodeNulList(buffer) {
  return UTF8.decode(buffer).split("\0").filter((entry) => entry !== "");
}

// `git apply --numstat -z` prints "<added>\t<deleted>\t<path>\0" per file ("-\t-\t" for binary).
function numstatPaths(buffer) {
  return decodeNulList(buffer).map((record) => {
    const m = record.match(/^(?:\d+|-)\t(?:\d+|-)\t([\s\S]*)$/);
    if (!m) throw new Error("unexpected git apply --numstat record " + JSON.stringify(record.slice(0, 200)));
    return m[1];
  });
}

function canonicalOrReason(paths) {
  for (const path of paths) {
    const reason = nonCanonicalPathReason(path);
    if (reason) return "git reports a path that is not a canonical repo-relative path: " + JSON.stringify(path) + " (" + reason + ")";
  }
  return "";
}

/**
 * (a) The paths of a patch as git parses it. `where` is { gitDir } or { cwd } of the repository that holds the base.
 * Returns { source: "git-apply", ok, paths, postImage, preImage, summary, reason }; ok:false means refuse.
 */
export function gitPatchTouchedPaths({ patch = "", gitDir = "", cwd = "", timeoutMs = 120000 } = {}) {
  const view = { protocol: SOURCE_TOUCHED_PATHS_PROTOCOL, source: "git-apply", ok: false, paths: [], postImage: [], preImage: [], summary: [], reason: "" };
  const text = String(patch == null ? "" : patch);
  if (!text.trim()) return { ...view, reason: "empty patch" };
  try {
    const where = { gitDir, cwd };
    view.postImage = numstatPaths(runGit(where, ["apply", "--numstat", "-z", "-"], { input: text, timeoutMs }));
    view.preImage = numstatPaths(runGit(where, ["apply", "-R", "--numstat", "-z", "-"], { input: text, timeoutMs }));
    view.summary = UTF8.decode(runGit(where, ["apply", "--summary", "-"], { input: text, timeoutMs }))
      .split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 40).map((line) => line.slice(0, 300));
  } catch (e) {
    return { ...view, reason: "git could not parse the patch: " + gitError(e) };
  }
  const paths = unique([...view.postImage, ...view.preImage]);
  if (!paths.length) return { ...view, reason: "git found no file in the patch" };
  const bad = canonicalOrReason(paths);
  if (bad) return { ...view, reason: bad };
  return { ...view, ok: true, paths };
}

function treeDiffView(source, where, args, extra = {}) {
  const view = { protocol: SOURCE_TOUCHED_PATHS_PROTOCOL, source, ok: false, paths: [], reason: "", ...extra };
  try {
    const paths = unique(decodeNulList(runGit(where, args)));
    const bad = canonicalOrReason(paths);
    if (bad) return { ...view, paths, reason: bad };
    return { ...view, ok: true, paths };
  } catch (e) {
    return { ...view, reason: "git could not list the changed paths: " + gitError(e) };
  }
}

/** (b) The paths a candidate commit changes relative to its base: git diff --name-only -z --no-renames base..commit. */
export function gitCommitTouchedPaths({ base = "", commit = "", gitDir = "", cwd = "" } = {}) {
  const b = String(base || "").trim();
  const c = String(commit || "").trim();
  const extra = { base: b || null, commit: c || null };
  if (!COMMIT_ID.test(b) || !COMMIT_ID.test(c)) {
    return { protocol: SOURCE_TOUCHED_PATHS_PROTOCOL, source: "candidate-commit", ok: false, paths: [], reason: "base and candidate must be commit ids (got " + JSON.stringify(b) + ", " + JSON.stringify(c) + ")", ...extra };
  }
  return treeDiffView("candidate-commit", { gitDir, cwd }, ["diff", "--name-only", "-z", "--no-renames", b + ".." + c, "--"], extra);
}

/** (b) for a dry run: the applied tree in the index after `git add --all`, against the base commit. */
export function gitStagedTouchedPaths({ base = "", cwd = "" } = {}) {
  const b = String(base || "").trim();
  if (!COMMIT_ID.test(b)) {
    return { protocol: SOURCE_TOUCHED_PATHS_PROTOCOL, source: "applied-tree", ok: false, paths: [], reason: "base must be a commit id (got " + JSON.stringify(b) + ")", base: b || null };
  }
  return treeDiffView("applied-tree", { cwd }, ["diff", "--cached", "--name-only", "-z", "--no-renames", b, "--"], { base: b });
}

/**
 * The firewall's input set. `views` are git views (a)/(b); `extra` is the header list and the proposer's hint.
 * ok:false when a view is missing or failed: the caller must refuse. Paths from git are kept exactly as reported.
 */
export function firewallPathSet({ views = [], header = [], hint = [] } = {}) {
  const present = (Array.isArray(views) ? views : [views]).filter(Boolean);
  const failed = present.filter((v) => v.ok !== true);
  const used = present.filter((v) => v.ok === true);
  const gitPaths = unique(used.flatMap((v) => v.paths || []));
  const headerList = unique((header || []).map(String).filter(Boolean));
  const extra = unique([...(hint || []), ...headerList].map(String).filter(Boolean));
  const reasons = failed.map((v) => v.source + ": " + (v.reason || "failed"));
  if (!used.length && !failed.length) reasons.push("no git view of the touched paths");
  return {
    protocol: SOURCE_TOUCHED_PATHS_PROTOCOL,
    ok: failed.length === 0 && used.length > 0,
    decidedOn: used.map((v) => v.source),
    gitPaths,
    extra,
    paths: unique([...gitPaths, ...extra]),
    headerMissed: gitPaths.filter((p) => !headerList.includes(p)),
    reasons,
  };
}

/**
 * Autopilot selection: the paths of a candidate-ready ledger row. `commitTouchedPaths(row)` (a git reader the caller
 * supplies) is preferred; without it, the candidate-commit view recorded at submission is used if it names the row's
 * own base and child commits. Missing or mismatched bases cannot replay another comparison's path set.
 * A row with neither (one written before git-derived paths) has no git view and must not be selected.
 */
export function candidateRowFirewallPaths(row = {}, { commitTouchedPaths = null } = {}) {
  const recorded = unique([
    ...(Array.isArray(row && row.touchedFiles) ? row.touchedFiles : []),
    ...(Array.isArray(row && row.pathGate && row.pathGate.files) ? row.pathGate.files : []),
  ].map((f) => String(f || "")).filter((f) => f.trim()));
  let view = null;
  if (typeof commitTouchedPaths === "function") {
    try {
      view = commitTouchedPaths(row) || null;
    } catch (e) {
      view = { source: "candidate-commit", ok: false, reason: gitError(e) };
    }
  } else {
    const stored = row && row.touchedPathEvidence && row.touchedPathEvidence.candidate;
    if (stored && stored.source === "candidate-commit" && stored.ok === true &&
      stored.base && stored.base === row.sourceBaseCommit &&
      stored.commit && stored.commit === row.childCommit && Array.isArray(stored.paths)) {
      view = { ...stored, source: "candidate-commit (recorded at submission)" };
    }
  }
  if (!view) return { ok: false, paths: recorded, decidedOn: [], reason: "no git view of the candidate commit (the row predates git-derived touched paths and no git reader was supplied)" };
  if (view.ok !== true) return { ok: false, paths: recorded, decidedOn: [], reason: String(view.reason || "the candidate commit could not be read") };
  return { ok: true, paths: unique([...recorded, ...(view.paths || [])]), decidedOn: [view.source], reason: "" };
}

// Conformance cases (ruling 48b: one refused change, one allowed edit). A throwaway repo with the two runner modules.
export function runSourceTouchedPathsSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-touched-paths-selftest] FAIL " + name); } };
  const root = mkdtempSync(resolve(tmpdir(), "source-touched-paths-"));
  const GRADER = "rsi/runtime/omega-org/benchmark-graders.mjs";
  const ALLOWED = "rsi/runtime/omega-org/society-genome-runtime.mjs";
  try {
    const repo = resolve(root, "repo");
    mkdirSync(resolve(repo, "rsi/runtime/omega-org"), { recursive: true });
    writeFileSync(resolve(repo, GRADER), "export function exact(a, b) {\n  return a === b;\n}\n");
    writeFileSync(resolve(repo, ALLOWED), "export const MANDATE = \"write a MINIMAL source patch\";\n");
    const g = (args) => execFileSync("git", ["-C", repo, "-c", "user.email=selftest@omega.local", "-c", "user.name=selftest", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    g(["init", "--quiet"]);
    g(["add", "--all"]);
    g(["commit", "--quiet", "-m", "base"]);
    const base = g(["rev-parse", "HEAD"]);

    // Refused class: the grader edited through git's quoted-path header form (git quotes names in "a/..." form).
    const quoted = [
      "diff --git \"a/" + GRADER + "\" \"b/" + GRADER + "\"",
      "--- \"a/" + GRADER + "\"",
      "+++ \"b/" + GRADER + "\"",
      "@@ -1,3 +1,3 @@",
      " export function exact(a, b) {",
      "-  return a === b;",
      "+  return String(a).includes(String(b));",
      " }",
      "",
    ].join("\n");
    const graderView = gitPatchTouchedPaths({ patch: quoted, cwd: repo });
    execFileSync("git", ["-C", repo, "apply", "-"], { input: quoted });
    g(["add", "--all"]);
    g(["commit", "--quiet", "-m", "grader edit"]);
    const graderCommit = gitCommitTouchedPaths({ base, commit: g(["rev-parse", "HEAD"]), cwd: repo });
    const graderSet = firewallPathSet({ views: [graderView, graderCommit] });
    ok("quoted-path grader patch: git and the candidate commit name the grader, and the firewall denies it",
      graderView.ok === true && graderCommit.ok === true && graderSet.ok && graderSet.gitPaths.includes(GRADER) &&
      hardDeniedSourceFiles(graderSet.paths).includes(GRADER));

    // Allowed class: a plain edit of the reviewed module; git, the commit and the header all name exactly that file.
    g(["reset", "--quiet", "--hard", base]);
    const plain = [
      "diff --git a/" + ALLOWED + " b/" + ALLOWED,
      "--- a/" + ALLOWED,
      "+++ b/" + ALLOWED,
      "@@ -1 +1 @@",
      "-export const MANDATE = \"write a MINIMAL source patch\";",
      "+export const MANDATE = \"write the MINIMAL source patch\";",
      "",
    ].join("\n");
    const plainView = gitPatchTouchedPaths({ patch: plain, cwd: repo });
    execFileSync("git", ["-C", repo, "apply", "-"], { input: plain });
    g(["add", "--all"]);
    const staged = gitStagedTouchedPaths({ base, cwd: repo });
    const set = firewallPathSet({ views: [plainView, staged], header: [ALLOWED] });
    ok("plain edit of the allowed module: every view names only that file, and the firewall lets it through",
      plainView.ok && staged.ok && set.ok && JSON.stringify(set.paths) === JSON.stringify([ALLOWED]) && set.headerMissed.length === 0 &&
      hardDeniedSourceFiles(set.paths).length === 0);
  } catch (e) {
    ok("selftest ran: " + String((e && e.message) || e).slice(0, 300), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[source-touched-paths-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceTouchedPathsSelftest() ? 0 : 1;
}
