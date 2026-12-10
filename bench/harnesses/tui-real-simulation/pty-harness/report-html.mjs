import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  tuiSimulationArtifactPath,
  tuiSimulationRunsDir,
} from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");

const args = process.argv.slice(2);
let runsDir = process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
let corpusPath = process.env.TUI_SIM_CORPUS ?? resolve(programDir, "corpus-10k.json");
let seed = Number(process.env.TUI_SIM_NEXT_SEED ?? 4);
let count = Number(process.env.TUI_SIM_NEXT_COUNT ?? 4);
let outPath = tuiSimulationArtifactPath("report.html");
let maxTimelines = Number(process.env.TUI_SIM_REPORT_TIMELINES ?? 24);
let maxRawLines = Number(process.env.TUI_SIM_REPORT_RAW_LINES ?? 90);
let maxSnapshotFrames = Number(process.env.TUI_SIM_REPORT_SNAPSHOT_FRAMES ?? 3);
let reuseAudits = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--runs-dir") {
    runsDir = args[++i] ?? runsDir;
  } else if (arg === "--corpus") {
    corpusPath = args[++i] ?? corpusPath;
  } else if (arg === "--seed") {
    seed = Number(args[++i] ?? seed);
  } else if (arg === "--count") {
    count = Number(args[++i] ?? count);
  } else if (arg === "--out") {
    outPath = resolve(args[++i] ?? outPath);
  } else if (arg === "--max-timelines") {
    maxTimelines = Number(args[++i] ?? maxTimelines);
  } else if (arg === "--max-raw-lines") {
    maxRawLines = Number(args[++i] ?? maxRawLines);
  } else if (arg === "--max-snapshot-frames") {
    maxSnapshotFrames = Number(args[++i] ?? maxSnapshotFrames);
  } else if (arg === "--reuse-audits") {
    reuseAudits = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node report-html.mjs [--runs-dir dir] [--corpus path] [--seed n] [--count n] [--out path] [--max-timelines n] [--max-raw-lines n] [--max-snapshot-frames n] [--reuse-audits]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

runsDir = resolve(runsDir);
corpusPath = resolve(corpusPath);
outPath = resolve(outPath);

function walkFiles(root, predicate, out = []) {
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const path = resolve(root, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (name === ".private" || name.startsWith(".omega-probe-private-")) continue;
      walkFiles(path, predicate, out);
    } else if (predicate(path)) {
      out.push(path);
    }
  }
  return out;
}

function parseJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { parseError: error instanceof Error ? error.message : String(error) };
  }
}

function fileMtime(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function html(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function rel(path) {
  return relative(programDir, path).replace(/\\/g, "/");
}

function compactJson(value, limit = 900) {
  const text = JSON.stringify(value ?? {}, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n...` : text;
}

function reusedAudit(name) {
  if (!reuseAudits) return undefined;
  const path = tuiSimulationArtifactPath(name);
  if (!existsSync(path)) throw new Error(`cannot reuse missing audit: ${path}`);
  const parsed = parseJson(path);
  if (parsed?.parseError) throw new Error(`cannot reuse invalid audit ${path}: ${parsed.parseError}`);
  return parsed;
}

function readRawExcerpt(rawTextPath) {
  if (!existsSync(rawTextPath)) return "";
  const lines = readFileSync(rawTextPath, "utf8")
    .replace(/\r/g, "")
    .split("\n");
  if (lines.length <= maxRawLines) return lines.join("\n").trimEnd();
  const headCount = Math.max(20, Math.floor(maxRawLines * 0.35));
  const tailCount = Math.max(20, maxRawLines - headCount);
  return [
    ...lines.slice(0, headCount),
    "",
    `... ${lines.length - headCount - tailCount} lines omitted ...`,
    "",
    ...lines.slice(-tailCount),
  ].join("\n").trimEnd();
}

function rawTextForTimeline(timelinePath) {
  if (timelinePath.endsWith(".raw.timeline.json")) {
    return timelinePath.slice(0, -".timeline.json".length) + ".txt";
  }
  if (timelinePath.endsWith(".timeline.json")) {
    return timelinePath.slice(0, -".timeline.json".length) + ".txt";
  }
  return "";
}

function rawCaptureForTimeline(timelinePath) {
  return timelinePath.endsWith(".timeline.json")
    ? timelinePath.slice(0, -".timeline.json".length)
    : "";
}

function runProgressReport() {
  const run = spawnSync("node", [
    resolve(here, "progress-report.mjs"),
    "--json",
    "--runs-dir",
    runsDir,
    "--corpus",
    corpusPath,
    "--seed",
    String(seed),
    "--count",
    String(count),
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    throw new Error(run.error?.message ?? `progress-report exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`);
  }
  return JSON.parse(run.stdout);
}

function runObjectiveAudit() {
  const reused = reusedAudit("objective-audit.json");
  if (reused !== undefined) return reused;
  const run = spawnSync("node", [
    resolve(here, "objective-audit.mjs"),
    "--json",
    "--runs-dir",
    runsDir,
    "--corpus",
    corpusPath,
    "--seed",
    String(seed),
    "--count",
    String(count),
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      complete: false,
      counts: { error: 1 },
      requirements: [],
      missingOrBlocked: ["objective_audit_failed"],
      auditError: run.error?.message ?? `objective-audit exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`,
    };
  }
  try {
    return JSON.parse(run.stdout || "{}");
  } catch {
    return {
      complete: false,
      counts: { error: 1 },
      requirements: [],
      missingOrBlocked: ["objective_audit_parse_failed"],
      auditError: (run.stdout || run.stderr || "").slice(-1000),
    };
  }
}

function runProviderDoctor() {
  const reused = reusedAudit("provider-doctor.json");
  if (reused !== undefined) return reused;
  const run = spawnSync("node", [
    resolve(here, "provider-doctor.mjs"),
    "--json",
    "--runs-dir",
    runsDir,
    "--corpus",
    corpusPath,
    "--seed",
    String(seed),
    "--count",
    String(count),
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      overall: "blocked",
      latestUsableNonMock: [],
      backends: [],
      doctorError: run.error?.message ?? `provider-doctor exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`,
    };
  }
  try {
    return JSON.parse(run.stdout || "{}");
  } catch {
    return {
      overall: "blocked",
      latestUsableNonMock: [],
      backends: [],
      doctorError: (run.stdout || run.stderr || "").slice(-1000),
    };
  }
}

function runInteractionAudit() {
  const reused = reusedAudit("interaction-audit.json");
  if (reused !== undefined) return reused;
  const run = spawnSync("node", [
    resolve(here, "interaction-audit.mjs"),
    "--json",
    "--runs-dir",
    runsDir,
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      complete: false,
      counts: { error: 1 },
      requirements: [],
      auditError: run.error?.message ?? `interaction-audit exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`,
    };
  }
  try {
    return JSON.parse(run.stdout || "{}");
  } catch {
    return {
      complete: false,
      counts: { error: 1 },
      requirements: [],
      auditError: (run.stdout || run.stderr || "").slice(-1000),
    };
  }
}

function runLiveBatchReadiness() {
  const reused = reusedAudit("live-batch-readiness.json");
  if (reused !== undefined) return reused;
  const run = spawnSync("node", [
    resolve(here, "live-batch-readiness.mjs"),
    "--json",
    "--runs-dir",
    runsDir,
    "--corpus",
    corpusPath,
    "--seed",
    String(seed),
    "--count",
    String(count),
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      status: "error",
      canRunLiveBatch: false,
      readinessError: run.error?.message ?? `live-batch-readiness exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`,
    };
  }
  try {
    return JSON.parse(run.stdout || "{}");
  } catch {
    return {
      status: "error",
      canRunLiveBatch: false,
      readinessError: (run.stdout || run.stderr || "").slice(-1000),
    };
  }
}

function screenSnapshot(rawPath) {
  if (!existsSync(rawPath)) return { snapshotError: "raw capture unavailable" };
  const persistedPath = `${rawPath}.screen.json`;
  if (existsSync(persistedPath)) {
    const parsed = parseJson(persistedPath);
    return {
      ...parsed,
      frames: Array.isArray(parsed.frames) ? parsed.frames.slice(-maxSnapshotFrames) : parsed.frames,
      persistedPath,
    };
  }
  const run = spawnSync("node", [
    resolve(here, "screen-snapshot.mjs"),
    rawPath,
    "--frames",
    String(maxSnapshotFrames),
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    return {
      snapshotError: run.error?.message ?? `screen-snapshot exited ${run.status}`,
      stderr: (run.stderr || run.stdout || "").slice(-500),
    };
  }
  try {
    return JSON.parse(run.stdout || "{}");
  } catch {
    return { snapshotError: "failed to parse screen-snapshot output", stdout: (run.stdout || "").slice(-500) };
  }
}

function statusClass(status) {
  if (status === "pass") return "pass";
  if (status === "missing") return "missing";
  return "warn";
}

function statusPill(status) {
  return `<span class="pill ${statusClass(status)}">${html(status)}</span>`;
}

function section(title, body) {
  return `<section><h2>${html(title)}</h2>${body}</section>`;
}

function card(label, value, sub = "") {
  return `<div class="card"><div class="label">${html(label)}</div><div class="value">${html(value)}</div>${sub ? `<div class="sub">${html(sub)}</div>` : ""}</div>`;
}

function table(headers, rows) {
  return `<table><thead><tr>${headers.map((h) => `<th>${html(h)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function row(cells) {
  return `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
}

function gateRows(progress) {
  const gates = [
    ...(progress.coverage?.requiredCategoryCoverage ?? []),
    ...(progress.coverage?.gates ?? []),
  ];
  return gates.map((gate) => row([
    `<code>${html(gate.id)}</code>`,
    html(gate.label),
    statusPill(gate.status),
    `<pre class="mini">${html(compactJson(gate.evidence, 700))}</pre>`,
  ]));
}

function backendRows(progress) {
  const latest = progress.progress?.preflightEvidence?.latestByBackend ?? {};
  return Object.values(latest)
    .sort((a, b) => String(a.backend).localeCompare(String(b.backend)))
    .map((backend) => row([
      `<code>${html(backend.backend)}</code>`,
      backend.taskOk === true ? statusPill("pass") : statusPill("missing"),
      html(backend.reason ?? "unknown"),
      html(backend.providerError === true ? "yes" : "no"),
      html(backend.answerPreview ?? ""),
      `<code>${html(rel(backend.file ?? ""))}</code>`,
    ]));
}

function providerDoctorRows(doctor) {
  return (doctor.backends ?? []).map((backend) => row([
    `<code>${html(backend.backend)}</code>`,
    backend.latestStatus === "pass" ? statusPill("pass") : statusPill("missing"),
    html(backend.category ?? "unknown"),
    `<pre class="mini">${html(compactJson(backend.evidence, 600))}</pre>`,
    `<pre class="mini">${html(compactJson(backend.localSignals, 700))}</pre>`,
    html(backend.nextAction ?? ""),
  ]));
}

function interactionAuditRows(audit) {
  return (audit.requirements ?? []).map((item) => row([
    `<code>${html(item.id)}</code>`,
    statusPill(item.status),
    html(item.answer ?? ""),
    `<pre class="mini">${html(compactJson(item.evidence, 850))}</pre>`,
    html(item.caveat ?? ""),
  ]));
}

function liveBatchReadinessRows(readiness) {
  const batchIds = Array.isArray(readiness.nextBatch)
    ? readiness.nextBatch.map((task) => task.id).join(", ")
    : "";
  return [
    row([
      "Status",
      statusPill(readiness.status === "ready" || readiness.status === "completed" ? "pass" : "missing"),
      html(readiness.status ?? "unknown"),
    ]),
    row(["Selected Backend", html(readiness.selectedBackend ?? ""), `<pre class="mini">${html(compactJson(readiness.selectedBackendStatus, 900))}</pre>`]),
    row(["Next Batch", html(batchIds), `<pre class="mini">${html(compactJson(readiness.nextBatch, 1200))}</pre>`]),
    row(["Next Action", html(readiness.nextAction ?? ""), html(readiness.caveat ?? "")]),
    row(["Preflight Command", "", `<pre>${html(readiness.command?.shell?.preflight ?? "")}</pre>`]),
    row(["Cycle Command", "", `<pre>${html(readiness.command?.shell?.cycle ?? "")}</pre>`]),
  ];
}

function probeRows(progress) {
  const files = progress.progress?.probeEvidence?.files ?? [];
  return files.map((probe) => row([
    `<code>${html(probe.mode)}</code>`,
    probe.ok === true ? statusPill("pass") : statusPill("missing"),
    html(probe.provider ?? ""),
    html(probe.scripted === true ? "yes" : "no"),
    html(probe.why ?? ""),
    `<code>${html(rel(probe.file ?? ""))}</code>`,
  ]));
}

function nextBatchRows(progress) {
  const next = Array.isArray(progress.nextBatch) ? progress.nextBatch : [];
  return next.map((task) => row([
    `<code>${html(task.id)}</code>`,
    html(task.category),
    html(task.family),
    html(String(task.timeout ?? "")),
    html((task.gold ?? task.want ?? "").toString().slice(0, 180)),
  ]));
}

function failureRows(progress) {
  return (progress.recentFailures ?? []).map((failure) => row([
    `<code>${html(failure.id)}</code>`,
    html(failure.category),
    html(failure.reason),
    html(failure.providerError === true ? "yes" : "no"),
    html(failure.answerPreview ?? ""),
    `<code>${html(rel(failure.artifact ?? ""))}</code>`,
  ]));
}

function auditRows(audit) {
  return (audit.requirements ?? []).map((item) => row([
    `<code>${html(item.id)}</code>`,
    html(item.requirement),
    statusPill(item.status),
    `<pre class="mini">${html(compactJson({
      evidence: item.evidence,
      artifacts: item.artifacts,
      note: item.note,
    }, 950))}</pre>`,
  ]));
}

function timelineCards() {
  const timelineFiles = walkFiles(runsDir, (path) => path.endsWith(".timeline.json"))
    .sort((a, b) => fileMtime(b) - fileMtime(a))
    .slice(0, Math.max(0, maxTimelines));
  return timelineFiles.map((timelinePath) => {
    const parsed = parseJson(timelinePath);
    const summary = parsed.summary ?? {};
    const rawPath = rawTextForTimeline(timelinePath);
    const rawCapturePath = rawCaptureForTimeline(timelinePath);
    const rawExcerpt = readRawExcerpt(rawPath);
    const snapshot = screenSnapshot(rawCapturePath);
    const events = Array.isArray(parsed.events) ? parsed.events.slice(0, 18) : [];
    const finalScreen = Array.isArray(snapshot?.final?.lines) ? snapshot.final.lines.join("\n") : "";
    const frameOptions = Array.isArray(snapshot?.frames)
      ? snapshot.frames.map((frame) => `<details><summary>frame ${html(frame.index)} · ${html(frame.reason)}</summary><pre>${html((frame.lines ?? []).join("\n"))}</pre></details>`).join("")
      : "";
    return `<article class="timeline">
      <h3><code>${html(rel(timelinePath))}</code></h3>
      <div class="timeline-meta">
        <span>events: ${html(summary.eventCount ?? events.length)}</span>
        <span>actions: ${html(summary.actionCount ?? 0)}</span>
        <span>repaints: ${html(snapshot.repaintCount ?? "n/a")}</span>
        <span>final error: ${html(summary.finalProviderError ?? "none")}</span>
      </div>
      <div class="split">
        <div>
          <h4>Action Timeline</h4>
          <ol>${events.map((event) => `<li><span class="event-kind">${html(event.kind)}</span> ${html(event.text)}</li>`).join("")}</ol>
        </div>
        <div>
          <h4>Reconstructed Final Screen</h4>
          <pre>${html(finalScreen || snapshot.snapshotError || "screen snapshot unavailable")}</pre>
          ${frameOptions ? `<div class="frames">${frameOptions}</div>` : ""}
          <h4>User-Visible TUI Excerpt</h4>
          <pre>${html(rawExcerpt || "raw text capture unavailable")}</pre>
        </div>
      </div>
    </article>`;
  }).join("\n");
}

function render(progress) {
  const audit = runObjectiveAudit();
  const providerDoctor = runProviderDoctor();
  const interactionAudit = runInteractionAudit();
  const liveBatchReadiness = runLiveBatchReadiness();
  const missing = [
    ...(progress.coverage?.requiredCategoryCoverage ?? []),
    ...(progress.coverage?.gates ?? []),
  ].filter((gate) => gate.status !== "pass").map((gate) => gate.id);
  const generated = new Date().toISOString();
  const cards = [
    card("Raw TUI Captures", progress.captures?.rawText ?? 0, `${progress.captures?.standaloneRawText ?? 0} standalone`),
    card("Screen Snapshots", progress.captures?.screenSnapshots ?? 0, `${progress.captures?.screenSnapshotRepaints ?? 0} repaints`),
    card("Timelines", progress.captures?.timelineArtifacts ?? 0, `${progress.captures?.standaloneTimelineArtifacts ?? 0} standalone`),
    card("Result Attempts", progress.progress?.resultAttempts ?? 0, `uiOk ${progress.progress?.uiOk ?? 0}, taskOk ${progress.progress?.taskOk ?? 0}`),
    card("Objective Audit", audit.complete === true ? "complete" : "incomplete", `counts ${JSON.stringify(audit.counts ?? {})}`),
    card("Provider Doctor", providerDoctor.overall ?? "unknown", `usable live: ${(providerDoctor.latestUsableNonMock ?? []).join(", ") || "none"}`),
    card("Interaction Audit", interactionAudit.complete === true ? "complete" : "incomplete", `counts ${JSON.stringify(interactionAudit.counts ?? {})}`),
    card("Live Batch", liveBatchReadiness.status ?? "unknown", `backend ${liveBatchReadiness.selectedBackend ?? "n/a"}`),
    card("Probe Artifacts", progress.captures?.probeArtifacts ?? 0, `${progress.progress?.probeEvidence?.ok ?? 0} passing`),
    card("Preflights", progress.captures?.preflightArtifacts ?? 0, `missing gates: ${missing.length}`),
    card("Next Batch", Array.isArray(progress.nextBatch) ? progress.nextBatch.length : "error", Array.isArray(progress.nextBatch) ? progress.nextBatch.map((task) => task.id).join(", ") : String(progress.nextBatch?.error ?? "")),
  ].join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Omega TUI Real Simulation Report</title>
<style>
:root { color-scheme: dark; --bg: #101214; --panel: #171b20; --panel2: #1d232a; --text: #e7edf3; --muted: #9aa7b4; --line: #34404b; --pass: #3f8f6b; --missing: #b65d5d; --warn: #b88b3c; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 1480px; margin: 0 auto; padding: 28px; }
h1 { margin: 0 0 6px; font-size: 28px; letter-spacing: 0; }
h2 { margin: 30px 0 12px; font-size: 20px; letter-spacing: 0; }
h3 { margin: 0 0 10px; font-size: 15px; letter-spacing: 0; }
h4 { margin: 0 0 8px; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
p, .sub { color: var(--muted); }
code { color: #c9d7e4; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 18px 0 24px; }
.card, section, .timeline { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
.card { padding: 14px; }
.label { color: var(--muted); font-size: 12px; }
.value { font-size: 24px; font-weight: 650; margin-top: 4px; overflow-wrap: anywhere; }
section { padding: 18px; margin: 14px 0; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 9px 10px; border-bottom: 1px solid var(--line); vertical-align: top; text-align: left; }
th { color: var(--muted); font-weight: 650; font-size: 12px; }
.pill { display: inline-block; min-width: 58px; padding: 2px 8px; border-radius: 999px; text-align: center; font-size: 12px; font-weight: 650; }
.pill.pass { background: color-mix(in srgb, var(--pass) 25%, transparent); color: #9ce0bf; }
.pill.missing { background: color-mix(in srgb, var(--missing) 25%, transparent); color: #ffb1b1; }
.pill.warn { background: color-mix(in srgb, var(--warn) 25%, transparent); color: #f0cd8b; }
pre { margin: 0; padding: 12px; overflow: auto; background: #0c0f12; border: 1px solid #252d35; border-radius: 6px; color: #d7e0e8; font: 12px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
pre.mini { max-height: 170px; }
.timeline { padding: 16px; margin: 12px 0; }
.timeline-meta { display: flex; flex-wrap: wrap; gap: 8px 14px; color: var(--muted); margin-bottom: 14px; }
.split { display: grid; grid-template-columns: minmax(280px, .8fr) minmax(360px, 1.2fr); gap: 14px; align-items: start; }
ol { margin: 0; padding-left: 22px; }
li { margin: 0 0 8px; }
.event-kind { color: #89bce8; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
details { margin: 8px 0 12px; }
summary { cursor: pointer; color: var(--muted); }
@media (max-width: 900px) { main { padding: 14px; } .split { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<main>
<h1>Omega TUI Real Simulation Report</h1>
<p>Generated ${html(generated)} from <code>${html(rel(runsDir))}</code>. This report is a static index over real PTY/TUI captures, reconstructed screen snapshots, stripped user-visible transcripts, action timelines, probes, and backend preflights.</p>
<div class="grid">${cards}</div>
${section("Objective Audit", table(["Requirement", "Original Scope", "Status", "Evidence"], auditRows(audit)))}
${section("Coverage Gates", table(["Gate", "Requirement", "Status", "Evidence"], gateRows(progress)))}
${section("Provider Doctor", table(["Backend", "Current", "Category", "Evidence", "Local Signals", "Next Action"], providerDoctorRows(providerDoctor)))}
${section("Latest Backend Preflights", table(["Backend", "Current", "Reason", "Provider Error", "Preview", "Artifact"], backendRows(progress)))}
${section("Live Batch Readiness", table(["Field", "Value", "Detail"], liveBatchReadinessRows(liveBatchReadiness)))}
${section("Interaction Audit", table(["Behavior", "Status", "Answer", "Evidence", "Caveat"], interactionAuditRows(interactionAudit)))}
${section("Focused Probes", table(["Mode", "Status", "Provider", "Scripted", "Why", "Artifact"], probeRows(progress)))}
${section("Recent Task Failures", table(["Task", "Category", "Reason", "Provider Error", "Preview", "Artifact"], failureRows(progress)))}
${section("Next Four-Task Batch", table(["Task", "Category", "Family", "Timeout", "Oracle"], nextBatchRows(progress)))}
${section("Progress JSON", `<pre>${html(compactJson({
    corpus: progress.corpus,
    captures: progress.captures,
    progress: {
      selectedOrAttemptedTaskIds: progress.progress?.selectedOrAttemptedTaskIds,
      resultAttempts: progress.progress?.resultAttempts,
      uiOk: progress.progress?.uiOk,
      taskOk: progress.progress?.taskOk,
      reasons: progress.progress?.reasons,
      byCategory: progress.progress?.byCategory,
      organs: progress.progress?.organs,
    },
    missingGates: missing,
  }, 5000))}</pre>`)}
${section("Recent User-Visible TUI Timelines", timelineCards())}
</main>
</body>
</html>
`;
}

const progress = runProgressReport();
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, render(progress));
console.log(JSON.stringify({
  ok: true,
  out: outPath,
  runsDir,
  rawText: progress.captures?.rawText ?? 0,
  timelines: progress.captures?.timelineArtifacts ?? 0,
  reusedAudits: reuseAudits,
  missingGates: [
    ...(progress.coverage?.requiredCategoryCoverage ?? []),
    ...(progress.coverage?.gates ?? []),
  ].filter((gate) => gate.status !== "pass").map((gate) => gate.id),
}, null, 2));
