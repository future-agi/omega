#!/usr/bin/env node
// source-patch-preflight - structural checks for proposed unified diffs.
//
// This runs before the git child-worktree apply gate. It does not prove a patch
// applies to the current tree; it rejects malformed payloads early with feedback
// the Matrix finalizer can repair.

import { fileURLToPath } from "node:url";

export const SOURCE_PATCH_PREFLIGHT_PROTOCOL = "omega-source-patch-preflight/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function hunkCounts(header) {
  const m = String(header || "").match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
  if (!m) return null;
  return {
    oldExpected: m[2] == null ? 1 : Number(m[2]),
    newExpected: m[4] == null ? 1 : Number(m[4]),
  };
}

function allowedFileHeaderLine(line) {
  return /^(diff --git |index |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |--- |\+\+\+ )/.test(line);
}

export function validateUnifiedDiffText(diff = {}) {
  const text = String(diff == null ? "" : diff);
  if (!text.trim()) return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "empty diff" };
  const lines = text.split(/\r?\n/);
  const firstNonBlank = lines.findIndex((line) => line.trim());
  if (firstNonBlank < 0) return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "empty diff" };
  if (/^```/.test(lines[firstNonBlank].trim())) {
    return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "diff contains markdown code fences; send raw unified diff only" };
  }
  if (!/^(diff --git |--- )/.test(lines[firstNonBlank])) {
    return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "first nonblank diff line must be diff --git or --- header; remove prose or JSON wrappers" };
  }
  if (/^GIT binary patch/m.test(text) || /^Binary files /m.test(text)) {
    return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "binary patches are not accepted in RSI source proposals" };
  }

  let sawHeader = false;
  let sawHunk = false;
  let inHunk = false;
  let oldExpected = 0;
  let newExpected = 0;
  let oldSeen = 0;
  let newSeen = 0;

  const finishHunk = (lineNo) => {
    if (!inHunk) return null;
    if (oldSeen !== oldExpected || newSeen !== newExpected) {
      return {
        ok: false,
        protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL,
        reason: "hunk line count mismatch before line " + lineNo + ": expected -" + oldExpected + "/+" + newExpected + " lines but saw -" + oldSeen + "/+" + newSeen,
      };
    }
    inHunk = false;
    oldExpected = newExpected = oldSeen = newSeen = 0;
    return null;
  };

  for (let i = firstNonBlank; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^```/.test(line.trim())) {
      return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "diff contains markdown code fence at line " + lineNo };
    }

    if (/^@@ /.test(line)) {
      const prior = finishHunk(lineNo);
      if (prior) return prior;
      const counts = hunkCounts(line);
      if (!counts || !Number.isFinite(counts.oldExpected) || !Number.isFinite(counts.newExpected)) {
        return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "malformed hunk header at line " + lineNo };
      }
      sawHunk = true;
      inHunk = true;
      oldExpected = counts.oldExpected;
      newExpected = counts.newExpected;
      oldSeen = 0;
      newSeen = 0;
      continue;
    }

    if (allowedFileHeaderLine(line)) {
      const prior = finishHunk(lineNo);
      if (prior) return prior;
      sawHeader = true;
      continue;
    }

    if (!inHunk) {
      if (!line.trim()) continue;
      return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "unexpected non-diff line before hunk at line " + lineNo + ": " + cleanText(line, 160) };
    }

    if (!line.trim() && oldSeen === oldExpected && newSeen === newExpected) {
      const prior = finishHunk(lineNo);
      if (prior) return prior;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) continue;
    const marker = line.slice(0, 1);
    if (marker !== " " && marker !== "+" && marker !== "-") {
      return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "hunk line " + lineNo + " must start with space, +, -, or no-newline marker" };
    }
    if (marker === " " || marker === "-") oldSeen++;
    if (marker === " " || marker === "+") newSeen++;
    if (oldSeen > oldExpected || newSeen > newExpected) {
      return {
        ok: false,
        protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL,
        reason: "hunk line count exceeds header at line " + lineNo + ": expected -" + oldExpected + "/+" + newExpected + " lines but saw -" + oldSeen + "/+" + newSeen,
      };
    }
  }

  const finalHunk = finishHunk(lines.length + 1);
  if (finalHunk) return finalHunk;
  if (!sawHeader) return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "diff has no file header" };
  if (!sawHunk) return { ok: false, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, reason: "diff has no @@ hunk; provide a unified diff, not a summary" };
  return { ok: true, protocol: SOURCE_PATCH_PREFLIGHT_PROTOCOL, hunks: true };
}

export function runSourcePatchPreflightSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-patch-preflight-selftest] FAIL " + name); } };
  const valid = [
    "diff --git a/rsi/components/a.mjs b/rsi/components/a.mjs",
    "index 1111111..2222222 100644",
    "--- a/rsi/components/a.mjs",
    "+++ b/rsi/components/a.mjs",
    "@@ -1,2 +1,2 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "",
  ].join("\n");
  ok("accepts normal unified diff", validateUnifiedDiffText(valid).ok === true);
  ok("rejects markdown fences", validateUnifiedDiffText("```diff\n" + valid + "```").ok === false);
  ok("rejects prose before header", validateUnifiedDiffText("Here is the patch:\n" + valid).ok === false);
  ok("rejects missing hunks", validateUnifiedDiffText("diff --git a/rsi/components/a.mjs b/rsi/components/a.mjs\n--- a/rsi/components/a.mjs\n+++ b/rsi/components/a.mjs\n").ok === false);
  ok("rejects hunk count mismatch", validateUnifiedDiffText(valid.replace("@@ -1,2 +1,2 @@", "@@ -1,3 +1,2 @@")).ok === false);
  ok("rejects unexpected hunk line", validateUnifiedDiffText(valid.replace(" const a = 1;", "const a = 1;")).ok === false);
  console.log("[source-patch-preflight-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourcePatchPreflightSelftest() ? 0 : 1;
}
