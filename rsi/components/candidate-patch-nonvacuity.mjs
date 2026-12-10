#!/usr/bin/env node
// candidate-patch-nonvacuity - reject SWE benchmark patches that only move text.
//
// source-nonvacuity protects Matrix self-edits when the base source is available.
// SWE benchmark candidates arrive as unified diffs, often without a full base
// checkout at the ranking/readiness boundary. This component is the diff-level
// negative control: comment-only, docstring-only, whitespace-only, and obvious
// dummy/progression patches cannot count as producer-verified RSI progress.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const CANDIDATE_PATCH_NONVACUITY_PROTOCOL = "omega-candidate-patch-nonvacuity/v0";

function clean(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\r/g, "").trim().slice(0, max);
}

function hashShort(value = "") {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

function normalizePath(value = "") {
  return clean(value, 400)
    .replace(/^"(.+)"$/, "$1")
    .replace(/^[ab]\//, "")
    .replace(/\\/g, "/");
}

function parsePatchTouchedFiles(patch = "") {
  const files = [];
  let current = "";
  const add = (path) => {
    const p = normalizePath(path);
    if (!p || p === "/dev/null" || p.includes("..") || p.startsWith("/")) return;
    current = p;
    if (!files.includes(p)) files.push(p);
  };
  for (const line of String(patch || "").split("\n")) {
    const diff = line.match(/^diff\s+--git\s+a\/(.+?)\s+b\/(.+?)\s*$/);
    if (diff) {
      add(diff[2]);
      continue;
    }
    const plus = line.match(/^\+\+\+\s+(?:b\/)?(.+?)\s*$/);
    if (plus) add(plus[1]);
  }
  return { files, current };
}

function stripInlineCommentLike(text = "") {
  let s = String(text || "").trim();
  if (!s) return "";
  if (/^#/.test(s) || /^\/\//.test(s) || /^\/\*/.test(s) || /^\*/.test(s) || /^\*\//.test(s) || /^<!--/.test(s) || /^--\s/.test(s)) return "";
  if (/^[rRuUbBfF]*("""|''')[\s\S]*\1\s*[;,]?$/.test(s)) return "";
  if (/^[rRuUbBfF]*(["'])[^=({\[]*?\1\s*[;,]?$/.test(s)) return "";
  s = s.replace(/\s+\/\/.*$/, "");
  s = s.replace(/\s+#.*$/, "");
  s = s.replace(/\s+\/\*.*?\*\/\s*$/, "");
  return s.trim();
}

function normalizedBehaviorLine(line = "") {
  return stripInlineCommentLike(line)
    .replace(/\s+/g, " ")
    .replace(/\s+([^\w$])/g, "$1")
    .replace(/([^\w$])\s+/g, "$1")
    .trim();
}

function isMaterialLine(line = "") {
  return normalizedBehaviorLine(line).length > 0;
}

function dummySignal(text = "") {
  const s = String(text || "");
  const hits = [];
  const patterns = [
    /\bdummy\b/i,
    /\bplaceholder\b/i,
    /\btest comment\b/i,
    /\bunblock(?:ing)?\s+(?:tool|workflow|pipeline|guard)\b/i,
    /\bmodified\s+for\s+.+\s+fix\b/i,
    /\bpatched\b/i,
    /\bno[- ]?op\b/i,
    /\bfinalizer\s+verified\b/i,
  ];
  for (const p of patterns) {
    const m = s.match(p);
    if (m) hits.push(m[0].slice(0, 80));
  }
  return [...new Set(hits)].slice(0, 8);
}

function isPatchMetadata(line = "") {
  return /^(diff --git|index |--- |\+\+\+ |@@|new file mode|deleted file mode|similarity index|rename from|rename to|old mode|new mode)/.test(line);
}

export function analyzeUnifiedDiffNonvacuity(patch = "", options = {}) {
  const text = String(patch == null ? "" : patch).replace(/\r/g, "");
  const lines = text.split("\n");
  const files = parsePatchTouchedFiles(text).files;
  const hasDiffShape = /(^diff --git\s|^@@\s|^---\s|^\+\+\+\s)/m.test(text);
  const added = [];
  const removed = [];
  const changedRaw = [];
  const dummySignals = dummySignal(text + "\n" + clean(options.note || "", 2000));

  for (const line of lines) {
    if (!line) continue;
    if (isPatchMetadata(line)) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      const body = line.slice(1);
      added.push(body);
      changedRaw.push(body);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      const body = line.slice(1);
      removed.push(body);
      changedRaw.push(body);
    }
  }

  const oldBehavior = removed.map(normalizedBehaviorLine).filter(Boolean).join("\n");
  const newBehavior = added.map(normalizedBehaviorLine).filter(Boolean).join("\n");
  const materialAdded = added.filter(isMaterialLine);
  const materialRemoved = removed.filter(isMaterialLine);
  const materialChangedLines = materialAdded.length + materialRemoved.length;
  const changedLines = added.length + removed.length;
  const base = {
    protocol: CANDIDATE_PATCH_NONVACUITY_PROTOCOL,
    ok: false,
    reason: "",
    patchChars: text.length,
    patchHash: hashShort(text),
    files,
    fileCount: files.length,
    hasDiffShape,
    changedLines,
    materialChangedLines,
    materialAddedLines: materialAdded.length,
    materialRemovedLines: materialRemoved.length,
    dummySignals,
    oldBehaviorHash: oldBehavior ? hashShort(oldBehavior) : "",
    newBehaviorHash: newBehavior ? hashShort(newBehavior) : "",
  };

  if (!text.trim()) return { ...base, reason: "empty patch" };
  if (!hasDiffShape) return { ...base, reason: "patch is not a unified diff" };
  if (!changedLines) return { ...base, reason: "patch has no changed lines" };
  if (!materialChangedLines) {
    return {
      ...base,
      reason: dummySignals.length
        ? "dummy/comment-only SWE patch: " + dummySignals.join(", ")
        : "behavioral no-op SWE patch: only comments/docstrings/whitespace changed",
    };
  }
  if (oldBehavior && newBehavior && oldBehavior === newBehavior) {
    return { ...base, reason: "behavioral no-op SWE patch: code body is unchanged after comment/whitespace normalization" };
  }
  if (dummySignals.length && materialChangedLines <= 1 && changedRaw.every((line) => /dummy|placeholder|test comment|unblock|patched|modified for/i.test(line))) {
    return { ...base, reason: "dummy SWE patch text is not a material fix: " + dummySignals.join(", ") };
  }
  return {
    ...base,
    ok: true,
    reason: "patch changes material source/config behavior",
  };
}

export function candidatePatchNonvacuity(candidate = {}, options = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  return analyzeUnifiedDiffNonvacuity(c.patch, {
    ...options,
    note: [options.note, c.note, c.by].filter(Boolean).join("\n"),
  });
}

export function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[candidate-patch-nonvacuity-selftest] FAIL " + name);
    }
  };

  const dummyComment = "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1 +1,2 @@\n def run():\n+    # dummy comment\n";
  ok("dummy comment patch rejected", candidatePatchNonvacuity({ patch: dummyComment, note: "Dummy change to unblock tool" }).ok === false);

  const inlineOnly = "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1 +1 @@\n-return value  # old explanation\n+return value  # modified for config fix\n";
  ok("inline comment-only patch rejected", candidatePatchNonvacuity({ patch: inlineOnly }).ok === false);

  const docstringOnly = "diff --git a/lib/ansible/plugins/connection/__init__.py b/lib/ansible/plugins/connection/__init__.py\n--- a/lib/ansible/plugins/connection/__init__.py\n+++ b/lib/ansible/plugins/connection/__init__.py\n@@ -1 +1 @@\n-\"\"\"ssh based connections\"\"\"\n+\"\"\"ssh based connections - patched\"\"\"\n";
  ok("docstring-only patch rejected", candidatePatchNonvacuity({ patch: docstringOnly }).ok === false);

  const materialCode = "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1,2 +1,2 @@\n def run(flag):\n-    return flag\n+    return not flag\n";
  ok("material code patch accepted", candidatePatchNonvacuity({ patch: materialCode }).ok === true);

  const materialConfig = "diff --git a/config.yaml b/config.yaml\n--- a/config.yaml\n+++ b/config.yaml\n@@ -1 +1 @@\n-timeout: 5\n+timeout: 30\n";
  ok("material config patch accepted", candidatePatchNonvacuity({ patch: materialConfig }).ok === true);

  const rawText = "please change foo";
  ok("non-diff patch rejected", candidatePatchNonvacuity({ patch: rawText }).ok === false);

  console.log("[candidate-patch-nonvacuity-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
