// source-diff-builder - safe helper for generated source replacement patches.
//
// The society can supply complete file content when unified diff authoring fails.
// This component validates the target under the source root before any write, uses
// a temp file outside the repo, and returns a normal unified diff for the matrix
// source-patch gate to apply in a child worktree.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function repoRelativePath(sourceRoot, targetFilePath) {
  const root = resolve(String(sourceRoot || "."));
  const raw = String(targetFilePath || "").trim();
  if (!raw) return { ok: false, reason: "targetFilePath is required" };
  const absTarget = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const rel = relative(root, absTarget).replace(/\\/g, "/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    return { ok: false, reason: "targetFilePath must be inside the source repo" };
  }
  if (/(^|\/)(\.git|node_modules)(\/|$)/.test(rel)) {
    return { ok: false, reason: "targetFilePath points at a non-source directory" };
  }
  return { ok: true, root, absTarget, repoPath: rel.replace(/^\.\//, "") };
}

function normalizeDiffHeaders(diff, repoPath) {
  return String(diff || "")
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) return "diff --git a/" + repoPath + " b/" + repoPath;
      if (line.startsWith("--- ")) return "--- a/" + repoPath;
      if (line.startsWith("+++ ")) return "+++ b/" + repoPath;
      return line;
    })
    .join("\n");
}

function looksLikePatchPayload(content) {
  const text = String(content || "");
  if (/^(diff --git |--- a\/|\+\+\+ b\/|@@ )/m.test(text)) return true;
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim());
  if (lines.length < 3) return false;
  const patchLines = lines.filter((line) => /^[+-](?:\s|$|import\b|export\b|const\b|let\b|var\b|function\b|class\b|if\b|for\b|while\b|return\b|\/\/|\*)/.test(line));
  if (patchLines.length < 3) return false;
  return patchLines.length / lines.length >= 0.4;
}

function readBaseContentForTarget({ pathCheck, baseGitDir, baseRef, maxBytes }) {
  let baseContent = null;
  let baseReason = "";
  if (baseGitDir) {
    try {
      baseContent = execFileSync("git", ["--git-dir", String(baseGitDir), "show", String(baseRef || "refs/heads/rsi/source/live") + ":" + pathCheck.repoPath], {
        encoding: "utf8",
        maxBuffer: Math.max(1024 * 1024, Number(maxBytes || DEFAULT_MAX_BYTES) * 2),
      });
    } catch (e) {
      baseReason = String((e && e.stderr) || (e && e.message) || e).slice(0, 500);
    }
  }
  if (baseContent == null) {
    if (!existsSync(pathCheck.absTarget)) {
      return { ok: false, reason: baseReason || "targetFilePath does not exist in source repo" };
    }
    try {
      if (!statSync(pathCheck.absTarget).isFile()) return { ok: false, reason: "targetFilePath is not a file" };
    } catch {
      return { ok: false, reason: "targetFilePath is not readable" };
    }
  }
  return { ok: true, baseContent };
}

// Anchored surgical edits: exact-match replacements against the base content.
// Far more reliable for a model than authoring unified-diff hunk arithmetic,
// and far safer than whole-file regeneration (untouched code CANNOT change).
export function applyAnchoredEdits({ baseContent, edits = [], maxEdits = 20 } = {}) {
  if (baseContent == null) return { ok: false, reason: "baseContent is required" };
  const list = Array.isArray(edits) ? edits : [];
  if (!list.length) return { ok: false, reason: "edits must be a non-empty array of {oldText, newText}" };
  if (list.length > maxEdits) return { ok: false, reason: "too many anchored edits (" + list.length + " > " + maxEdits + ")" };
  let content = String(baseContent);
  for (let i = 0; i < list.length; i++) {
    const edit = list[i] || {};
    const oldText = String(edit.oldText ?? "");
    const newText = String(edit.newText ?? "");
    if (!oldText) return { ok: false, editIndex: i, reason: "edit " + (i + 1) + ": oldText is required and must be non-empty" };
    if (oldText === newText) return { ok: false, editIndex: i, reason: "edit " + (i + 1) + ": oldText and newText are identical" };
    const first = content.indexOf(oldText);
    if (first < 0) {
      return { ok: false, editIndex: i, reason: "edit " + (i + 1) + ": oldText not found in the CURRENT file — copy it exactly (whitespace included) from the current source, not from memory" };
    }
    if (content.indexOf(oldText, first + 1) >= 0) {
      return { ok: false, editIndex: i, reason: "edit " + (i + 1) + ": oldText matches more than once — include more surrounding lines to make the anchor unique" };
    }
    content = content.slice(0, first) + newText + content.slice(first + oldText.length);
  }
  return { ok: true, content, applied: list.length };
}

export function buildRepoAnchoredEditDiff({
  sourceRoot,
  targetFilePath,
  edits = [],
  tempRoot = resolve(tmpdir(), "omega-source-diff"),
  maxBytes = DEFAULT_MAX_BYTES,
  baseGitDir = "",
  baseRef = "refs/heads/rsi/source/live",
} = {}) {
  const pathCheck = repoRelativePath(sourceRoot, targetFilePath);
  if (!pathCheck.ok) return pathCheck;
  const base = readBaseContentForTarget({ pathCheck, baseGitDir, baseRef, maxBytes });
  if (!base.ok) return base;
  const baseContent = base.baseContent == null
    ? (() => { try { return readFileSync(pathCheck.absTarget, "utf8"); } catch { return null; } })()
    : base.baseContent;
  if (baseContent == null) return { ok: false, reason: "targetFilePath is not readable" };
  const applied = applyAnchoredEdits({ baseContent, edits });
  if (!applied.ok) return applied;
  return buildRepoFileReplacementDiff({
    sourceRoot,
    targetFilePath,
    targetFileNewContent: applied.content,
    tempRoot,
    maxBytes,
    baseGitDir,
    baseRef,
  });
}

export function buildRepoFileReplacementDiff({
  sourceRoot,
  targetFilePath,
  targetFileNewContent,
  tempRoot = resolve(tmpdir(), "omega-source-diff"),
  maxBytes = DEFAULT_MAX_BYTES,
  baseGitDir = "",
  baseRef = "refs/heads/rsi/source/live",
} = {}) {
  const pathCheck = repoRelativePath(sourceRoot, targetFilePath);
  if (!pathCheck.ok) return pathCheck;
  const base = readBaseContentForTarget({ pathCheck, baseGitDir, baseRef, maxBytes });
  if (!base.ok) return base;
  const baseContent = base.baseContent;

  const content = String(targetFileNewContent ?? "");
  const bytes = Buffer.byteLength(content, "utf8");
  const limit = Math.max(1, Number(maxBytes || DEFAULT_MAX_BYTES));
  if (bytes > limit) return { ok: false, reason: "targetFileNewContent exceeds max bytes", bytes, maxBytes: limit };
  if (looksLikePatchPayload(content)) {
    return { ok: false, reason: "targetFileNewContent looks like a patch; provide whole file content there, or put a unified diff in diff" };
  }

  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(resolve(tempRoot, "source-diff-"));
  const oldFile = resolve(dir, "base-file");
  const tempFile = resolve(dir, "candidate-file");
  try {
    const fromFile = baseContent == null ? pathCheck.absTarget : oldFile;
    if (baseContent != null) writeFileSync(oldFile, baseContent, "utf8");
    writeFileSync(tempFile, content, "utf8");
    let diff = "";
    try {
      diff = execFileSync("git", ["diff", "--no-index", "--", fromFile, tempFile], {
        encoding: "utf8",
        maxBuffer: Math.max(1024 * 1024, bytes * 4 + 1024 * 1024),
      });
    } catch (e) {
      if (e && e.stdout) diff = String(e.stdout);
      else return { ok: false, reason: String((e && e.message) || e).slice(0, 500) };
    }
    const normalized = normalizeDiffHeaders(diff, pathCheck.repoPath);
    if (!normalized.trim()) return { ok: false, reason: "targetFileNewContent is unchanged" };
    return { ok: true, diff: normalized, repoPath: pathCheck.repoPath, bytes };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runSourceDiffBuilderSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-diff-builder-selftest] FAIL " + name); } };
  const root = mkdtempSync(resolve(tmpdir(), "source-diff-builder-"));
  try {
    const repo = resolve(root, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(resolve(repo, "a.mjs"), "const x = 1;\n", "utf8");
    const changed = buildRepoFileReplacementDiff({ sourceRoot: repo, targetFilePath: "a.mjs", targetFileNewContent: "const x = 2;\n", tempRoot: resolve(root, "tmp") });
    ok("builds diff", changed.ok && /diff --git a\/a\.mjs b\/a\.mjs/.test(changed.diff));
    ok("normalizes old header", changed.ok && /^--- a\/a\.mjs/m.test(changed.diff));
    ok("normalizes new header", changed.ok && /^\+\+\+ b\/a\.mjs/m.test(changed.diff));
    ok("rejects outside path before write", buildRepoFileReplacementDiff({ sourceRoot: repo, targetFilePath: "../outside.mjs", targetFileNewContent: "x" }).ok === false);
    ok("rejects unchanged content", buildRepoFileReplacementDiff({ sourceRoot: repo, targetFilePath: "a.mjs", targetFileNewContent: "const x = 1;\n" }).ok === false);
    ok("rejects oversized content", buildRepoFileReplacementDiff({ sourceRoot: repo, targetFilePath: "a.mjs", targetFileNewContent: "abcd", maxBytes: 3 }).ok === false);
    ok("rejects patch payload in new content", buildRepoFileReplacementDiff({ sourceRoot: repo, targetFilePath: "a.mjs", targetFileNewContent: "@@ -1 +1 @@\n-const x = 1;\n+export const x = 2;\n" }).ok === false);
    const baseRepo = resolve(root, "base-repo");
    const bareRepo = resolve(root, "bare.git");
    mkdirSync(baseRepo, { recursive: true });
    writeFileSync(resolve(baseRepo, "b.mjs"), "const y = 1;\n", "utf8");
    execFileSync("git", ["init", "--quiet"], { cwd: baseRepo });
    execFileSync("git", ["config", "user.email", "omega@example.test"], { cwd: baseRepo });
    execFileSync("git", ["config", "user.name", "Omega Test"], { cwd: baseRepo });
    execFileSync("git", ["add", "b.mjs"], { cwd: baseRepo });
    execFileSync("git", ["commit", "--quiet", "-m", "base"], { cwd: baseRepo });
    execFileSync("git", ["init", "--bare", "--quiet", bareRepo]);
    execFileSync("git", ["push", "--quiet", bareRepo, "HEAD:refs/heads/rsi/source/live"], { cwd: baseRepo });
    const liveWorktree = resolve(root, "live-worktree");
    mkdirSync(liveWorktree, { recursive: true });
    writeFileSync(resolve(liveWorktree, "b.mjs"), "const y = 999;\n", "utf8");
    const fromBare = buildRepoFileReplacementDiff({
      sourceRoot: liveWorktree,
      targetFilePath: "b.mjs",
      targetFileNewContent: "const y = 2;\n",
      tempRoot: resolve(root, "tmp"),
      baseGitDir: bareRepo,
    });
    ok("uses source-live base over dirty worktree", fromBare.ok && /-const y = 1;/.test(fromBare.diff) && !/-const y = 999;/.test(fromBare.diff));

    // Anchored surgical edits
    writeFileSync(resolve(repo, "c.mjs"), "export const A = 1;\nexport function f() { return A; }\nexport function g() { return A; }\n", "utf8");
    const anchored = buildRepoAnchoredEditDiff({
      sourceRoot: repo,
      targetFilePath: "c.mjs",
      edits: [{ oldText: "export function f() { return A; }", newText: "export function f() { return A + 1; }" }],
      tempRoot: resolve(root, "tmp"),
    });
    ok("anchored edit builds a diff", anchored.ok && /return A \+ 1;/.test(anchored.diff));
    ok("anchored edit leaves other functions untouched", anchored.ok && !/[+-]export function g/.test(anchored.diff));
    ok("anchored rejects ambiguous anchor", buildRepoAnchoredEditDiff({ sourceRoot: repo, targetFilePath: "c.mjs", edits: [{ oldText: "return A; }", newText: "return 2; }" }], tempRoot: resolve(root, "tmp") }).ok === false);
    ok("anchored rejects missing anchor with guidance", /not found in the CURRENT file/.test(buildRepoAnchoredEditDiff({ sourceRoot: repo, targetFilePath: "c.mjs", edits: [{ oldText: "no such text", newText: "x" }], tempRoot: resolve(root, "tmp") }).reason || ""));
    ok("anchored rejects empty edits", buildRepoAnchoredEditDiff({ sourceRoot: repo, targetFilePath: "c.mjs", edits: [], tempRoot: resolve(root, "tmp") }).ok === false);
    const multi = applyAnchoredEdits({ baseContent: "a\nb\nc\n", edits: [{ oldText: "a\n", newText: "A\n" }, { oldText: "c\n", newText: "C\n" }] });
    ok("multiple anchored edits apply sequentially", multi.ok && multi.content === "A\nb\nC\n" && multi.applied === 2);
    ok("anchored edits read base from source-live ref", (() => {
      const viaBare = buildRepoAnchoredEditDiff({
        sourceRoot: liveWorktree,
        targetFilePath: "b.mjs",
        edits: [{ oldText: "const y = 1;", newText: "const y = 3;" }],
        tempRoot: resolve(root, "tmp"),
        baseGitDir: bareRepo,
      });
      return viaBare.ok && /\+const y = 3;/.test(viaBare.diff);
    })());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[source-diff-builder-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceDiffBuilderSelftest() ? 0 : 1;
}
