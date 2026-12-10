// source-edit-contract-context - compact contract context for self-edits.
//
// The source gate already rejects broken exports/protocols/selftests. This
// component turns those gate contracts plus recent rejection rows into a small
// prompt block so Matrix can repair the exact source-edit failure before it
// proposes another child lineage.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceContractHintsForFile } from "./source-contract-registry.mjs";

export const SOURCE_EDIT_CONTRACT_CONTEXT_PROTOCOL = "omega-source-edit-contract-context/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeSourceText(value) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function limitRenderedText(value, max = 4200) {
  const limit = Math.max(1200, Number(max) || 4200);
  const text = normalizeSourceText(value).replace(/[ \t]+$/gm, "").trim();
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(200, limit - 48)).trimEnd() + "\n...[source-edit-context truncated]";
}

function sourceAnchorExcerpt(source = "", maxChars = 6000) {
  const text = normalizeSourceText(source).trimEnd();
  if (!text) return "";
  const limit = Math.max(800, Number(maxChars) || 6000);
  if (text.length <= limit) return text;
  const headChars = Math.max(400, Math.floor(limit * 0.68));
  const tailChars = Math.max(240, limit - headChars - 96);
  return [
    text.slice(0, headChars).trimEnd(),
    "...[middle omitted; inspect current file before broad rewrite if needed]...",
    text.slice(-tailChars).trimStart(),
  ].join("\n\n");
}

function uniq(values = []) {
  return [...new Set(values.map((value) => cleanText(value, 400)).filter(Boolean))];
}

function repoRelativePath(sourceRoot, file) {
  const root = resolve(String(sourceRoot || "."));
  const raw = cleanText(file, 600);
  if (!raw) return "";
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const rel = relative(root, abs).replace(/\\/g, "/");
  if (!rel || rel === "." || rel.startsWith("../") || isAbsolute(rel)) return "";
  if (/(^|\/)(\.git|node_modules)(\/|$)/.test(rel)) return "";
  return rel.replace(/^\.\//, "");
}

export function exportedNamesFromSource(source = "") {
  const text = String(source || "");
  const names = [];
  const direct = /\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let match = null;
  while ((match = direct.exec(text))) names.push(match[1]);
  const named = /\bexport\s*{\s*([^}]+)\s*}/g;
  while ((match = named.exec(text))) {
    for (const part of String(match[1] || "").split(",")) {
      const bits = part.trim().split(/\s+as\s+/i).map((bit) => bit.trim()).filter(Boolean);
      const name = bits[bits.length - 1] || bits[0] || "";
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) names.push(name);
    }
  }
  return uniq(names).sort();
}

export function protocolConstantsFromSource(source = "") {
  const text = String(source || "");
  const out = [];
  const re = /\b(?:export\s+)?const\s+([A-Z0-9_]*PROTOCOL[A-Z0-9_]*)\s*=\s*["']([^"']+)["']/g;
  let match = null;
  while ((match = re.exec(text))) out.push({ name: match[1], value: match[2] });
  return out.filter((item, idx) => out.findIndex((other) => other.name === item.name && other.value === item.value) === idx);
}

export function sourceHasSelftestEntrypoint(source = "") {
  const text = String(source || "");
  return /--selftest/.test(text) && /process\.argv/.test(text);
}

function rowMatchesGoal(row, ids) {
  if (!ids.size) return true;
  return ids.has(cleanText(row && row.task, 220)) ||
    ids.has(cleanText(row && row.goalId, 220)) ||
    ids.has(cleanText(row && row.id, 220));
}

function rowTouchedFiles(row) {
  return uniq(Array.isArray(row && row.touchedFiles) ? row.touchedFiles : []);
}

function rowFailureText(row) {
  const checks = (Array.isArray(row && row.syntaxChecks) ? row.syntaxChecks : [])
    .filter((check) => check && check.ok === false)
    .slice(0, 4)
    .map((check) => cleanText([
      check.file ? "file=" + check.file : "",
      check.kind ? "kind=" + check.kind : "",
      check.reason ? "reason=" + check.reason : "",
    ].filter(Boolean).join(" "), 500))
    .filter(Boolean);
  const direct = cleanText((row && (row.reason || row.applyReason || row.commitReason)) || "", 700);
  return uniq([...checks, direct].filter(Boolean)).join(" | ");
}

function selectRows({ sourceRows = [], goalIds = [], files = [], maxRows = 5 } = {}) {
  const ids = new Set(uniq(goalIds));
  const fileSet = new Set(uniq(files));
  return (Array.isArray(sourceRows) ? sourceRows : [])
    .filter((row) => row && row.protocol === "omega-rsi-source-proposal/v0")
    .filter((row) => rowMatchesGoal(row, ids))
    .filter((row) => {
      // When the current goal is known, the newest goal-local rejection is the
      // repair target even if it touched a file outside the seed hints. Keeping
      // a file filter here made Matrix blind to exactly the file it had just
      // failed to anchor.
      if (ids.size) return true;
      if (!fileSet.size) return true;
      const touched = rowTouchedFiles(row);
      return !touched.length || touched.some((file) => fileSet.has(file));
    })
    .slice(-Math.max(1, Number(maxRows) || 5));
}

function fileSummary(sourceRoot, file, { maxSourceChars = 6000 } = {}) {
  const repoPath = repoRelativePath(sourceRoot, file);
  if (!repoPath) return null;
  const abs = resolve(sourceRoot, repoPath);
  let source = "";
  let exists = false;
  try {
    exists = existsSync(abs);
    if (exists) source = readFileSync(abs, "utf8");
  } catch {
    source = "";
  }
  const exports = source ? exportedNamesFromSource(source) : [];
  const protocols = source ? protocolConstantsFromSource(source) : [];
  return {
    file: repoPath,
    exists,
    bytes: Buffer.byteLength(source || "", "utf8"),
    exports,
    protocols,
    selftest: sourceHasSelftestEntrypoint(source),
    contractHints: sourceContractHintsForFile(repoPath),
    anchorExcerpt: sourceAnchorExcerpt(source, maxSourceChars),
  };
}

export function buildSourceEditContractContext({
  sourceRoot = ".",
  files = [],
  sourceRows = [],
  goalIds = [],
  maxRows = 5,
  maxSourceChars = 6000,
} = {}) {
  const seededFiles = uniq(files);
  const selectedRows = selectRows({ sourceRows, goalIds, files: seededFiles, maxRows });
  const rowFiles = selectedRows.flatMap(rowTouchedFiles);
  const allFiles = uniq([...seededFiles, ...rowFiles])
    .filter((file) => /^(rsi\/components|rsi\/runtime)\//.test(file))
    .slice(0, 8);
  const summaries = allFiles.map((file) => fileSummary(sourceRoot, file, { maxSourceChars })).filter(Boolean);
  const failures = selectedRows
    .filter((row) => {
      const decision = cleanText(row && row.decision, 80).toLowerCase();
      return decision === "rejected" || row.applyOk === false || row.syntaxOk === false || row.commitOk === false;
    })
    .map((row) => ({
      ts: cleanText(row.ts, 80),
      proposalId: cleanText(row.proposalId, 140),
      decision: cleanText(row.decision, 80),
      touchedFiles: rowTouchedFiles(row),
      applyOk: row.applyOk === true,
      syntaxOk: row.syntaxOk === true,
      commitOk: row.commitOk === true,
      failure: rowFailureText(row),
    }));
  return {
    protocol: SOURCE_EDIT_CONTRACT_CONTEXT_PROTOCOL,
    files: summaries,
    failures,
    rules: [
      "Preserve every listed export, protocol constant, and --selftest entrypoint.",
      "Repair the newest gate failure exactly; avoid broad rewrites after contract failures.",
      "Prefer a minimal unified diff for one function or export unless the complete file is already inspected.",
      "If using targetFileNewContent, provide the complete current file with all listed exports and selftest preserved.",
    ],
  };
}

export function renderSourceEditContractContext(args = {}) {
  const maxChars = Math.max(1200, Number(args.maxChars) || 4200);
  const maxSourceChars = Math.max(800, Number(args.maxSourceChars) || Math.min(40000, Math.floor(maxChars * 0.75)));
  const ctx = buildSourceEditContractContext({ ...args, maxSourceChars });
  if (!ctx.files.length && !ctx.failures.length) return "";
  const lines = [
    "SOURCE EDIT CONTRACT CONTEXT",
    "Use this before propose_source_patch. The gate will reject code that violates these contracts.",
  ];
  if (ctx.files.length) {
    lines.push("Files/contracts:");
    for (const file of ctx.files) {
      lines.push("- " + file.file + " exists=" + String(file.exists) + " bytes=" + file.bytes);
      lines.push("  exports=" + (file.exports.length ? file.exports.join(", ") : "<none detected>"));
      lines.push("  protocols=" + (file.protocols.length ? file.protocols.map((p) => p.name + "=" + p.value).join(", ") : "<none detected>"));
      lines.push("  selftest=" + (file.selftest ? "present" : "not detected"));
      if (file.contractHints.length) {
        for (const hint of file.contractHints.slice(0, 6)) lines.push("  contract=" + hint);
      }
    }
  }
  if (ctx.failures.length) {
    lines.push("Recent gate failures to repair:");
    for (const row of ctx.failures.slice(-5)) {
      lines.push("- " + row.proposalId + " decision=" + row.decision +
        " applyOk=" + row.applyOk + " syntaxOk=" + row.syntaxOk + " commitOk=" + row.commitOk +
        " touched=" + (row.touchedFiles.join(", ") || "?"));
      if (row.failure) lines.push("  failure=" + row.failure);
    }
  }
  lines.push("Edit rules:");
  for (const rule of ctx.rules) lines.push("- " + rule);
  const excerpts = ctx.files.filter((file) => file.anchorExcerpt);
  if (excerpts.length) {
    lines.push("Exact current source excerpts for anchors:");
    for (const file of excerpts) {
      lines.push("- " + file.file + " exactCurrentSourceExcerpt:");
      lines.push("```" + file.file);
      lines.push(file.anchorExcerpt);
      lines.push("```");
    }
  }
  return limitRenderedText(lines.join("\n"), maxChars);
}

export function runSourceEditContractContextSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-edit-contract-context] FAIL " + name); } };
  const root = mkdtempSync(resolve(tmpdir(), "source-edit-contract-context-"));
  try {
    const file = resolve(root, "rsi/components/society-improvement-organ.mjs");
    mkdirSync(resolve(root, "rsi/components"), { recursive: true });
    writeFileSync(file, [
      "export const SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL = \"omega-society-improvement-organ/v0\";",
      "export function classifySocietyImprovementIssue() { return {}; }",
      "export function buildSocietyImprovementFeedbackRecord() { return {}; }",
      "export function planSocietyImprovementWork() { return {}; }",
      "export function runSocietyImprovementOrganSelftest() { return true; }",
      "if (process.argv.includes(\"--selftest\")) runSocietyImprovementOrganSelftest();",
      "",
    ].join("\n"), "utf8");
    const rendered = renderSourceEditContractContext({
      sourceRoot: root,
      files: ["rsi/components/society-improvement-organ.mjs"],
      goalIds: ["matrix-feedback-x"],
      sourceRows: [{
        protocol: "omega-rsi-source-proposal/v0",
        task: "matrix-feedback-x",
        proposalId: "src-x",
        decision: "rejected",
        touchedFiles: ["rsi/components/society-improvement-organ.mjs"],
        applyOk: true,
        syntaxOk: false,
        commitOk: false,
        syntaxChecks: [{ file: "rsi/components/society-improvement-organ.mjs", ok: false, kind: "source-contract", reason: "classification.actions must be an array" }],
      }],
    });
    ok("renders header", /SOURCE EDIT CONTRACT CONTEXT/.test(rendered));
    ok("renders exports", /classifySocietyImprovementIssue/.test(rendered));
    ok("renders protocol", /omega-society-improvement-organ\/v0/.test(rendered));
    ok("renders registered hint", /Loop-gap classifications/.test(rendered));
    ok("renders latest failure", /classification\.actions must be an array/.test(rendered));
    ok("renders exact source excerpt", /exactCurrentSourceExcerpt/.test(rendered) && /```rsi\/components\/society-improvement-organ\.mjs/.test(rendered));
    ok("preserves source newlines for anchors", rendered.includes("export function classifySocietyImprovementIssue() { return {}; }\nexport function buildSocietyImprovementFeedbackRecord() { return {}; }"));
    const crossFile = buildSourceEditContractContext({
      sourceRoot: root,
      files: ["rsi/components/society-improvement-organ.mjs"],
      goalIds: ["matrix-feedback-x"],
      sourceRows: [{
        protocol: "omega-rsi-source-proposal/v0",
        task: "matrix-feedback-x",
        proposalId: "src-y",
        decision: "rejected",
        touchedFiles: ["rsi/components/task-rotation-policy.mjs"],
        applyOk: false,
        syntaxOk: false,
        commitOk: false,
        reason: "anchor miss",
      }],
    });
    ok("goal rows outside seeded files remain visible", crossFile.failures.some((row) => row.proposalId === "src-y"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[source-edit-contract-context-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSourceEditContractContextSelftest() ? 0 : 1;
}
