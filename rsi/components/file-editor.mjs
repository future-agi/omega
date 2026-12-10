#!/usr/bin/env node
// file-editor - the universal STRONG editing flow for every Omega agent.
//
// State-of-the-art editing is a FLOW, not a write primitive:
//   1) VIEW    - numbered, pageable slices (never edit what you have not read)
//   2) EDIT    - anchored exact-match replacements (untouched code cannot change;
//                no unified-diff hunk arithmetic for the model to corrupt)
//   3) VERIFY  - automatic syntax check by file type + a compact diff preview
//                returned to the editor so mistakes surface immediately
//   4) UNDO    - timestamped backups make every edit reversible
//
// Reuses applyAnchoredEdits from source-diff-builder (one anchored-edit
// semantics everywhere: task files, container files, and source self-edits).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { applyAnchoredEdits } from "./source-diff-builder.mjs";

export const FILE_EDITOR_PROTOCOL = "omega-file-editor/v0";

const DEFAULT_BACKUP_ROOT = resolve(tmpdir(), "omega-file-editor-backups");
const KEEP_BACKUPS = 5;

// ── 1) VIEW ──────────────────────────────────────────────────────────────────
export function renderNumberedSlice(content, { offset = 1, limit = 200, maxChars = 9000 } = {}) {
  const lines = String(content == null ? "" : content).split("\n");
  const totalLines = lines.length;
  const start = Math.max(1, Math.floor(Number(offset) || 1));
  const count = Math.max(1, Math.floor(Number(limit) || 200));
  const slice = lines.slice(start - 1, start - 1 + count);
  const width = String(start + slice.length - 1).length;
  let text = slice.map((line, i) => String(start + i).padStart(width) + "\t" + line).join("\n");
  let truncated = false;
  if (text.length > maxChars) { text = text.slice(0, maxChars); truncated = true; }
  return {
    text,
    totalLines,
    shownStart: Math.min(start, totalLines),
    shownEnd: Math.min(start + slice.length - 1, totalLines),
    truncated,
    hasMore: start + slice.length - 1 < totalLines,
  };
}

// ── 3a) DIFF PREVIEW (compact line diff: common prefix/suffix + changed core) ─
export function unifiedDiffPreview(before, after, { context = 2, maxChars = 2500 } = {}) {
  const a = String(before == null ? "" : before).split("\n");
  const b = String(after == null ? "" : after).split("\n");
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let hiA = a.length - 1, hiB = b.length - 1;
  while (hiA >= lo && hiB >= lo && a[hiA] === b[hiB]) { hiA--; hiB--; }
  if (lo > hiA && lo > hiB) return "(no changes)";
  const ctxStart = Math.max(0, lo - context);
  const lines = ["@@ lines " + (ctxStart + 1) + ".." + (hiA + 1 + context) + " @@"];
  for (let i = ctxStart; i < lo; i++) lines.push("  " + a[i]);
  for (let i = lo; i <= hiA; i++) lines.push("- " + a[i]);
  for (let i = lo; i <= hiB; i++) lines.push("+ " + b[i]);
  for (let i = hiA + 1; i <= Math.min(a.length - 1, hiA + context); i++) lines.push("  " + a[i]);
  let text = lines.join("\n");
  if (text.length > maxChars) text = text.slice(0, maxChars) + "\n... (diff preview truncated)";
  return text;
}

// ── 3b) VERIFY (syntax check by extension; advisory when a checker is absent) ─
export function verifyContentSyntax({ path = "", content = "" } = {}) {
  const ext = (String(path).split(".").pop() || "").toLowerCase();
  if (ext === "json") {
    try { JSON.parse(String(content)); return { ok: true, kind: "json-parse" }; }
    catch (e) { return { ok: false, kind: "json-parse", reason: String(e && e.message || e).slice(0, 500) }; }
  }
  if (["mjs", "js", "cjs"].includes(ext)) {
    const dir = resolve(DEFAULT_BACKUP_ROOT, "syntax-check");
    mkdirSync(dir, { recursive: true });
    const tmp = resolve(dir, "check-" + Date.now() + "-" + Math.random().toString(16).slice(2) + "." + ext);
    try {
      writeFileSync(tmp, String(content), "utf8");
      execFileSync(process.execPath, ["--check", tmp], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, kind: "node-check" };
    } catch (e) {
      return { ok: false, kind: "node-check", reason: String((e && e.stderr) || (e && e.message) || e).slice(0, 800).replace(tmp, basename(String(path) || tmp)) };
    } finally {
      try { unlinkSync(tmp); } catch {}
    }
  }
  if (ext === "py") {
    const dir = resolve(DEFAULT_BACKUP_ROOT, "syntax-check");
    mkdirSync(dir, { recursive: true });
    const tmp = resolve(dir, "check-" + Date.now() + "-" + Math.random().toString(16).slice(2) + ".py");
    try {
      writeFileSync(tmp, String(content), "utf8");
      execFileSync("python3", ["-m", "py_compile", tmp], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, kind: "py-compile" };
    } catch (e) {
      const reason = String((e && e.stderr) || (e && e.message) || e);
      if (/ENOENT/.test(reason)) return { ok: true, kind: "py-compile-skipped", reason: "python3 not available on host" };
      return { ok: false, kind: "py-compile", reason: reason.slice(0, 800).replace(tmp, basename(String(path) || tmp)) };
    } finally {
      try { unlinkSync(tmp); } catch {}
    }
  }
  return { ok: true, kind: "no-syntax-check" };
}

// ── 4) BACKUPS / UNDO ────────────────────────────────────────────────────────
function backupDirFor(path, backupRoot) {
  const hash = createHash("sha256").update(String(path)).digest("hex").slice(0, 16);
  return resolve(backupRoot || DEFAULT_BACKUP_ROOT, hash);
}

function pruneBackups(dir, keep = KEEP_BACKUPS) {
  try {
    const entries = readdirSync(dir).filter((n) => n.startsWith("bak-")).sort();
    for (const name of entries.slice(0, Math.max(0, entries.length - keep))) {
      try { unlinkSync(resolve(dir, name)); } catch {}
    }
  } catch {}
}

export function saveBackup({ path, content, backupRoot } = {}) {
  const dir = backupDirFor(path, backupRoot);
  mkdirSync(dir, { recursive: true });
  const name = "bak-" + new Date().toISOString().replace(/[^0-9TZ]/g, "") + "-" + Math.random().toString(16).slice(2, 6);
  writeFileSync(resolve(dir, name), String(content == null ? "" : content), "utf8");
  pruneBackups(dir);
  return { dir, name };
}

export function undoLastEdit({ path, backupRoot } = {}) {
  const p = String(path || "");
  if (!p) return { ok: false, reason: "path is required" };
  const dir = backupDirFor(p, backupRoot);
  if (!existsSync(dir)) return { ok: false, reason: "no backups recorded for " + p };
  const entries = readdirSync(dir).filter((n) => n.startsWith("bak-")).sort();
  if (!entries.length) return { ok: false, reason: "no backups recorded for " + p };
  const newest = entries[entries.length - 1];
  const restored = readFileSync(resolve(dir, newest), "utf8");
  writeFileSync(p, restored, "utf8");
  try { unlinkSync(resolve(dir, newest)); } catch {}
  return { ok: true, restoredFrom: newest, remainingBackups: entries.length - 1, bytes: Buffer.byteLength(restored, "utf8") };
}

// ── 2+3) THE EDIT FLOW — ONE common implementation, pluggable IO ─────────────
// The flow (read → anchored apply → repair-hint on miss → verify → write →
// diff preview) is identical everywhere; only the IO differs (host fs, docker
// container, remote). Bindings supply {read, write, check, backup}; the host
// binding is editFileFlow below, the tb2 adapter binds docker exec IO.
export function anchoredRepairHint(before, edits, editIndex) {
  const failing = Array.isArray(edits) && Number.isFinite(editIndex) ? edits[editIndex] : null;
  if (!failing || !failing.oldText) return "";
  // Probe progressively shorter prefixes of the first anchor line so a
  // near-miss (typo/hallucinated tail) still locates the intended region.
  const firstLine = String(failing.oldText).split("\n")[0].trim();
  let idx = -1;
  for (let len = Math.min(firstLine.length, 80); len >= 12 && idx < 0; len = Math.floor(len * 0.6)) {
    idx = String(before).indexOf(firstLine.slice(0, len));
  }
  if (idx < 0) return "";
  const lineNo = String(before).slice(0, idx).split("\n").length;
  const view = renderNumberedSlice(before, { offset: Math.max(1, lineNo - 3), limit: 10, maxChars: 1200 });
  return "Closest match region (line " + lineNo + "):\n" + view.text;
}

export async function editFlowWithIO({
  path,
  edits = [],
  read,                       // async () => {ok, content, reason?}
  write,                      // async (content) => {ok, reason?}
  check = null,               // async (content) => {ok, kind, reason?} — null = skip verification
  backup = null,              // async (beforeContent) => {name?} — null = no backup/undo
  diffMaxChars = 2500,
} = {}) {
  if (typeof read !== "function" || typeof write !== "function") {
    return { ok: false, reason: "editFlowWithIO requires read and write IO bindings" };
  }
  const r = await read();
  if (!r || r.ok !== true) {
    return { ok: false, reason: (r && r.reason) || ("file not readable: " + String(path || "")) };
  }
  const before = String(r.content ?? "");

  const applied = applyAnchoredEdits({ baseContent: before, edits });
  if (!applied.ok) {
    return { ok: false, reason: applied.reason, editIndex: applied.editIndex, hint: anchoredRepairHint(before, edits, applied.editIndex) };
  }

  const checked = typeof check === "function" ? await check(applied.content) : { ok: true, kind: "verify-skipped" };
  if (!checked || checked.ok !== true) {
    // Verification failed: DO NOT write. The target is untouched.
    return {
      ok: false,
      reason: "edit applied cleanly but the result FAILS " + ((checked && checked.kind) || "verification") + " — file NOT written. Fix the edit and retry." + (checked && checked.reason ? " " + String(checked.reason).slice(0, 400) : ""),
      check: checked,
      diffPreview: unifiedDiffPreview(before, applied.content, { maxChars: diffMaxChars }),
    };
  }

  const backedUp = typeof backup === "function" ? await backup(before) : null;
  const w = await write(applied.content);
  if (!w || w.ok !== true) return { ok: false, reason: (w && w.reason) || "write failed" };
  return {
    ok: true,
    applied: applied.applied,
    bytes: Buffer.byteLength(applied.content, "utf8"),
    check: checked,
    diffPreview: unifiedDiffPreview(before, applied.content, { maxChars: diffMaxChars }),
    undo: backedUp && backedUp.name ? "undo_edit({path}) restores the previous content (backup " + backedUp.name + ")" : undefined,
  };
}

// Host-filesystem binding of the common flow.
export async function editFileFlow({ path, edits = [], verify = true, backupRoot, maxBytes = 4 * 1024 * 1024 } = {}) {
  const p = String(path || "");
  if (!p) return { ok: false, reason: "path is required" };
  return editFlowWithIO({
    path: p,
    edits,
    read: async () => {
      if (!existsSync(p)) return { ok: false, reason: "file not found: " + p + " — use write_file to create new files; edit_file only modifies existing ones" };
      try {
        if (!statSync(p).isFile()) return { ok: false, reason: "path is not a regular file: " + p };
        if (statSync(p).size > maxBytes) return { ok: false, reason: "file exceeds max editable size (" + statSync(p).size + " > " + maxBytes + " bytes)" };
        return { ok: true, content: readFileSync(p, "utf8") };
      } catch (e) {
        return { ok: false, reason: "file not readable: " + String(e && e.message || e).slice(0, 300) };
      }
    },
    write: async (content) => { writeFileSync(p, content, "utf8"); return { ok: true }; },
    check: verify ? async (content) => verifyContentSyntax({ path: p, content }) : null,
    backup: async (before) => saveBackup({ path: p, content: before, backupRoot }),
  });
}

// ── selftest ─────────────────────────────────────────────────────────────────
export async function runFileEditorSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[file-editor] FAIL " + name); } };
  const { mkdtempSync } = { mkdtempSync: (p) => { mkdirSync(p, { recursive: true }); return p; } };
  const root = resolve(tmpdir(), "file-editor-selftest-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6));
  mkdirSync(root, { recursive: true });
  const backupRoot = resolve(root, "backups");
  try {
    // VIEW
    const content = Array.from({ length: 50 }, (_, i) => "line " + (i + 1)).join("\n");
    const view = renderNumberedSlice(content, { offset: 10, limit: 5 });
    ok("view numbers lines from offset", /^10\tline 10/.test(view.text) && view.shownEnd === 14 && view.totalLines === 50 && view.hasMore === true);

    // EDIT flow happy path (js syntax verified)
    const f = resolve(root, "mod.mjs");
    writeFileSync(f, "export function add(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n", "utf8");
    const edit1 = await editFileFlow({ path: f, edits: [{ oldText: "return a + b;", newText: "return a + b + 0;" }], backupRoot });
    ok("edit applies and verifies", edit1.ok === true && edit1.check.kind === "node-check");
    ok("edit returns diff preview", /\+.*return a \+ b \+ 0;/.test(edit1.diffPreview));
    ok("edit leaves untouched code alone", readFileSync(f, "utf8").includes("return a * b;"));

    // VERIFY blocks broken syntax and does NOT write
    const beforeBroken = readFileSync(f, "utf8");
    const edit2 = await editFileFlow({ path: f, edits: [{ oldText: "return a * b;", newText: "return a * b; }" }], backupRoot });
    ok("broken syntax is blocked", edit2.ok === false && /FAILS node-check/.test(edit2.reason));
    ok("file untouched after blocked edit", readFileSync(f, "utf8") === beforeBroken);

    // Anchored failure gives repair hint with line region
    const edit3 = await editFileFlow({ path: f, edits: [{ oldText: "export function add(a, b) { WRONG", newText: "x" }], backupRoot });
    ok("missed anchor returns hint with region", edit3.ok === false && /not found/.test(edit3.reason) && /export function add/.test(edit3.hint || ""));

    // UNDO restores pre-edit content
    const undo = undoLastEdit({ path: f, backupRoot });
    ok("undo restores previous content", undo.ok === true && readFileSync(f, "utf8").includes("return a + b;") && !readFileSync(f, "utf8").includes("+ 0;"));

    // JSON verification
    const j = resolve(root, "cfg.json");
    writeFileSync(j, JSON.stringify({ a: 1, b: 2 }, null, 2), "utf8");
    const editJ = await editFileFlow({ path: j, edits: [{ oldText: '"a": 1', newText: '"a": 42' }], backupRoot });
    ok("json edit verifies and applies", editJ.ok === true && JSON.parse(readFileSync(j, "utf8")).a === 42);
    const editJBad = await editFileFlow({ path: j, edits: [{ oldText: '"b": 2', newText: '"b": 2,,' }], backupRoot });
    ok("json corruption blocked", editJBad.ok === false && JSON.parse(readFileSync(j, "utf8")).b === 2);

    // Missing file guidance
    ok("missing file points to write_file", /write_file/.test((await editFileFlow({ path: resolve(root, "nope.txt"), edits: [{ oldText: "a", newText: "b" }] })).reason));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[file-editor-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = (await runFileEditorSelftest()) ? 0 : 1;
}
