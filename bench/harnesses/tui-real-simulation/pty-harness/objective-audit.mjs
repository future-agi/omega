import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditCorpusFile,
  corpusContentUniquenessGate,
} from "./corpus-content-audit.mjs";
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
let outPath;
let jsonOnly = false;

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
    outPath = resolve(args[++i] ?? "");
  } else if (arg === "--json") {
    jsonOnly = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node objective-audit.mjs [--runs-dir dir] [--corpus path] [--seed n] [--count n] [--out path] [--json]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

runsDir = resolve(runsDir);
corpusPath = resolve(corpusPath);

function progressReport() {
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
  return JSON.parse(run.stdout || "{}");
}

function allGates(progress) {
  return [
    ...(progress.coverage?.requiredCategoryCoverage ?? []),
    ...(progress.coverage?.gates ?? []),
  ];
}

function gateMap(progress) {
  return new Map(allGates(progress).map((gate) => [gate.id, gate]));
}

function gateStatus(gates, ids) {
  const values = ids.map((id) => gates.get(id)).filter(Boolean);
  if (values.length !== ids.length) return "missing";
  if (values.every((gate) => gate.status === "pass")) return "pass";
  if (values.some((gate) => gate.status === "pass")) return "partial";
  return "missing";
}

function gateEvidence(gates, ids) {
  return ids.reduce((acc, id) => {
    acc[id] = gates.get(id)?.evidence ?? null;
    return acc;
  }, {});
}

function req(id, requirement, status, evidence, artifacts = [], note = "") {
  return {
    id,
    requirement,
    status,
    evidence,
    artifacts,
    ...(note ? { note } : {}),
  };
}

function readProviderDoctor() {
  const path = tuiSimulationArtifactPath("provider-doctor.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { doctorError: "failed to parse provider-doctor.json" };
  }
}

function readInteractionAudit() {
  const path = tuiSimulationArtifactPath("interaction-audit.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { auditError: "failed to parse interaction-audit.json" };
  }
}

function readLiveBatchReadiness() {
  const path = tuiSimulationArtifactPath("live-batch-readiness.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { readinessError: "failed to parse live-batch-readiness.json" };
  }
}

function buildAudit(progress, corpusContentGate) {
  const gates = gateMap(progress);
  gates.set(corpusContentGate.id, corpusContentGate);
  const liveGate = gates.get("live_provider_available");
  const latestByBackend = liveGate?.evidence?.latestByBackend ?? {};
  const liveProviderStatus = liveGate?.status === "pass" ? "pass" : "blocked";
  const providerDoctor = readProviderDoctor();
  const interactionAudit = readInteractionAudit();
  const liveBatchReadiness = readLiveBatchReadiness();
  const categories = [
    "category_research",
    "category_browser",
    "category_coding",
    "category_tool-call",
    "category_terminal",
    "category_computer-use",
    "category_render",
  ];
  const organGates = [
    "tool_action_evidence",
    "shell_action_evidence",
    "remote_clone_evidence",
    "coding_edit_and_test_evidence",
    "society_or_task_tree_evidence",
    "memory_probe_evidence",
    "tool_forging_probe_evidence",
    "tool_forge_adoption_evidence",
    "live_society_coordination_evidence",
    "live_steer_acceptance",
    "live_capability_acceptance",
    "live_reopen_acceptance",
  ];
  const requirements = [
    req(
      "benchlm_10k_corpus",
      "Prepare a 10,000-task BenchLM-style agentic corpus with long-running/hard tasks.",
      gateStatus(gates, ["corpus_10k", "corpus_content_uniqueness"]),
      {
        ...(gates.get("corpus_10k")?.evidence ?? {}),
        uniqueIds: corpusContentGate.evidence.uniqueIds,
        uniquePayloads: corpusContentGate.evidence.uniquePayloads,
        duplicatePayloadRecords: corpusContentGate.evidence.duplicatePayloadRecords,
        duplicatePayloadGroups: corpusContentGate.evidence.duplicatePayloadGroups,
        contentUniqueness: corpusContentGate.evidence,
      },
      ["corpus-10k.summary.json", "corpus-10k.json", "pty-harness/corpus-content-audit.mjs"],
      corpusContentGate.status === "pass"
        ? ""
        : corpusContentGate.evidence.failureReasons.join("; "),
    ),
    req(
      "real_tui_capture",
      "Run Omega through the real TUI/PTY and record what the user sees.",
      gateStatus(gates, ["real_tui_raw_captures", "screen_snapshot_artifacts", "user_visible_timelines"]),
      gateEvidence(gates, ["real_tui_raw_captures", "screen_snapshot_artifacts", "user_visible_timelines"]),
      ["runs/**/*.raw", "runs/**/*.raw.txt", "runs/**/*.screen.json", "runs/**/*.timeline.json", "report.html"],
    ),
    req(
      "action_and_result_logging",
      "Record all visible actions, tool cards, shell commands, errors, and final task/user result separately.",
      gateStatus(gates, ["user_visible_timelines", "tool_action_evidence", "shell_action_evidence", "ui_result_separation"]),
      gateEvidence(gates, ["user_visible_timelines", "tool_action_evidence", "shell_action_evidence", "ui_result_separation"]),
      ["pty-harness/timeline.mjs", "pty-harness/diagnose.mjs", "pty-harness/outcome.mjs"],
    ),
    req(
      "repeat_batch_loop",
      "Select batches of four, skip attempted ids, diagnose, fix, and continue the loop across the corpus.",
      gates.get("batch_of_four_repeat_loop")?.status === "pass" ? "pass" : "missing",
      {
        selectedOrAttemptedTaskIds: progress.progress?.selectedOrAttemptedTaskIds,
        nextBatch: progress.nextBatch,
        gate: gates.get("batch_of_four_repeat_loop")?.evidence,
        liveBatchReadiness: liveBatchReadiness === undefined ? undefined : {
          status: liveBatchReadiness.status,
          selectedBackend: liveBatchReadiness.selectedBackend,
          canRunLiveBatch: liveBatchReadiness.canRunLiveBatch,
          deploymentReady: liveBatchReadiness.deploymentReady,
          quality: liveBatchReadiness.quality,
          nextAction: liveBatchReadiness.nextAction,
          command: liveBatchReadiness.command?.shell?.cycle,
        },
      },
      ["live-batch-readiness.json", "pty-harness/select-batch.mjs", "pty-harness/run-cycle.mjs", "pty-harness/progress-report.mjs"],
      "The loop machinery is proven; full 10k exhaustion is intentionally ongoing, not complete.",
    ),
    req(
      "category_coverage",
      "Cover research, browser/headless/computer-use, coding, tool-call, terminal, and rendering tasks.",
      gateStatus(gates, categories),
      gateEvidence(gates, categories),
      ["runs/**/result.json", "runs/**/*.timeline.json"],
    ),
    req(
      "organ_integration",
      "Check Omega organs: memory, tool forging, society/task-tree, browser/tool actions, coding edit/test, and shell/clone behavior.",
      gateStatus(gates, organGates),
      {
        ...gateEvidence(gates, organGates),
        interactionAudit: interactionAudit === undefined ? undefined : {
          complete: interactionAudit.complete,
          counts: interactionAudit.counts,
          requirements: (interactionAudit.requirements ?? []).map((item) => ({
            id: item.id,
            status: item.status,
          })),
        },
      },
      ["interaction-audit.json", "runs/local-provider-probes-20260708/*.probe.json", "runs/**/*.timeline.json"],
      "Explicit non-scripted OAuth forge adoption/invocation and explicit society delegation are proven. Organic automatic society/task-tree routing, default automatic memory recall, and true --continue transcript restoration remain separate acceptance gaps.",
    ),
    req(
      "ongoing_task_interaction",
      "Test talking to Omega during an ongoing task, queueing, and follow-up prompt reactions.",
      gateStatus(gates, [
        "ongoing_task_steering_probe_evidence",
        "capability_self_awareness_probe_evidence",
        "followup_reaction_probe_evidence",
      ]),
      {
        ...gateEvidence(gates, [
          "ongoing_task_steering_probe_evidence",
          "capability_self_awareness_probe_evidence",
          "followup_reaction_probe_evidence",
        ]),
        interactionAudit: interactionAudit === undefined ? undefined : {
          complete: interactionAudit.complete,
          counts: interactionAudit.counts,
          requirements: (interactionAudit.requirements ?? []).filter((item) =>
            ["ongoing_task_steering", "ongoing_task_queue", "capability_self_awareness_surface", "followup_prompt_reaction"].includes(item.id)
          ).map((item) => ({
            id: item.id,
            status: item.status,
            answer: item.answer,
            caveat: item.caveat,
          })),
        },
      },
      ["interaction-audit.json", "runs/local-provider-probes-20260708/steer-footer-fixed.raw.probe.json", "runs/local-provider-probes-20260708/queue.raw.probe.json", "runs/local-provider-probes-20260708/followup.raw.probe.json"],
    ),
    req(
      "live_provider_for_quality",
      "Use a live non-mock provider with OAuth/high effort/no timeout for real model task-quality batches.",
      liveProviderStatus,
      {
        latestUsableNonMock: liveGate?.evidence?.latestUsableNonMock ?? [],
        latestByBackend,
        timelineProviderErrors: liveGate?.evidence?.timelineProviderErrors,
        timelineFailovers: liveGate?.evidence?.timelineFailovers,
        providerDoctor: providerDoctor === undefined ? undefined : {
          overall: providerDoctor.overall,
          latestUsableNonMock: providerDoctor.latestUsableNonMock,
          blockers: (providerDoctor.backends ?? []).filter((backend) => backend.latestStatus !== "pass").map((backend) => ({
            backend: backend.backend,
            category: backend.category,
            reason: backend.evidence?.reason,
            nextAction: backend.nextAction,
          })),
        },
        liveBatchReadiness: liveBatchReadiness === undefined ? undefined : {
          status: liveBatchReadiness.status,
          selectedBackend: liveBatchReadiness.selectedBackend,
          canRunLiveBatch: liveBatchReadiness.canRunLiveBatch,
          deploymentReady: liveBatchReadiness.deploymentReady,
          quality: liveBatchReadiness.quality,
          selectedBackendStatus: liveBatchReadiness.selectedBackendStatus,
          nextAction: liveBatchReadiness.nextAction,
        },
      },
      [
        "live-batch-readiness.json",
        "provider-doctor.json",
        "runs/preflight-codex-oauth-current-20260709/preflight.json",
        "runs/preflight-openai-current-20260709/preflight.json",
        "runs/preflight-all-common-current-20260709/preflight.json",
      ],
      liveProviderStatus === "blocked"
        ? "Current non-mock backend preflights fail for provider auth/reachability/setup; echo remains only a control backend."
        : "",
    ),
    req(
      "task_quality_progress",
      "Measure real task quality and continue diagnose/fix/repeat on live benchmark batches.",
      liveProviderStatus === "pass" && Number(progress.progress?.currentCorpus?.taskOk ?? 0) > 0 ? "partial" : "blocked",
      {
        resultAttempts: progress.progress?.currentCorpus?.resultAttempts,
        uiOk: progress.progress?.currentCorpus?.uiOk,
        taskOk: progress.progress?.currentCorpus?.taskOk,
        reasons: progress.progress?.currentCorpus?.reasons,
        recentFailures: progress.progress?.currentCorpus?.recentFailures?.slice?.(-5) ?? [],
        evidenceScope: "current-corpus-id-matched-attempts",
        scopeCaveat: progress.progress?.currentCorpus?.caveat,
        liveBatchReadiness: liveBatchReadiness === undefined ? undefined : {
          status: liveBatchReadiness.status,
          selectedBackend: liveBatchReadiness.selectedBackend,
          canRunLiveBatch: liveBatchReadiness.canRunLiveBatch,
          deploymentReady: liveBatchReadiness.deploymentReady,
          quality: liveBatchReadiness.quality,
          nextBatch: (liveBatchReadiness.nextBatch ?? []).map((task) => task.id),
          command: liveBatchReadiness.command?.shell?.cycle,
        },
      },
      ["live-batch-readiness.json", "runs/**/result.json", "SCORECARD.md"],
      "Existing run history has real successes and failures. Backend readiness only means the next batch can launch; deployment-quality readiness stays false until live task quality and provider stability improve.",
    ),
  ];
  const counts = requirements.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] ?? 0) + 1;
    return acc;
  }, {});
  const complete = requirements.every((item) => item.status === "pass");
  return {
    generatedAt: new Date().toISOString(),
    objective: "Real Omega TUI simulation over a 10k BenchLM-style corpus, four-task diagnose/fix/repeat batches, user-visible snapshots/logs, and all-organ integration coverage.",
    complete,
    counts,
    missingOrBlocked: requirements.filter((item) => item.status !== "pass").map((item) => item.id),
    gates: [corpusContentGate],
    requirements,
  };
}

const progress = progressReport();
const corpusContentGate = corpusContentUniquenessGate(auditCorpusFile(corpusPath));
const audit = buildAudit(progress, corpusContentGate);
const serialized = `${JSON.stringify(audit, null, 2)}\n`;
if (outPath) writeFileSync(outPath, serialized);

if (jsonOnly || outPath === undefined) {
  console.log(serialized);
} else {
  console.log(`objective audit: complete=${audit.complete} counts=${JSON.stringify(audit.counts)} missingOrBlocked=${JSON.stringify(audit.missingOrBlocked)}`);
  console.log(`wrote ${outPath}`);
}

process.exit(0);
