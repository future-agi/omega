import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tuiSimulationRunsDir } from "./runtime-paths.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const programDir = resolve(here, "..");

const args = process.argv.slice(2);
let runsDir = process.env.TUI_SIM_RUNS_DIR ?? tuiSimulationRunsDir();
let outPath;
let jsonOnly = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--runs-dir") {
    runsDir = args[++i] ?? runsDir;
  } else if (arg === "--out") {
    outPath = resolve(args[++i] ?? "");
  } else if (arg === "--json") {
    jsonOnly = true;
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node interaction-audit.mjs [--runs-dir dir] [--out path] [--json]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

runsDir = resolve(runsDir);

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
    }
    else if (predicate(path)) out.push(path);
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

function mtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function rel(path) {
  return relative(programDir, path).replace(/\\/g, "/");
}

function rawBaseForProbe(probePath) {
  return probePath.endsWith(".probe.json")
    ? probePath.slice(0, -".probe.json".length)
    : probePath;
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function finalScreenPreview(screenPath) {
  const parsed = existsSync(screenPath) ? parseJson(screenPath) : {};
  const lines = Array.isArray(parsed?.final?.lines) ? parsed.final.lines : [];
  return lines.slice(-12).join("\n").slice(0, 1400);
}

function timelinePreview(timelinePath) {
  const parsed = existsSync(timelinePath) ? parseJson(timelinePath) : {};
  return {
    actionCount: parsed?.summary?.actionCount ?? 0,
    finalProviderError: parsed?.summary?.finalProviderError ?? null,
    actionsPreview: Array.isArray(parsed?.summary?.actionsPreview)
      ? parsed.summary.actionsPreview.slice(0, 8)
      : [],
  };
}

function probeArtifact(probePath) {
  const parsed = parseJson(probePath);
  const rawBase = rawBaseForProbe(probePath);
  const rawTextPath = `${rawBase}.txt`;
  const timelinePath = `${rawBase}.timeline.json`;
  const screenPath = `${rawBase}.screen.json`;
  const turnsPath = parsed?.artifacts?.turns ?? `${rawBase}.turns.json`;
  const semanticPath = parsed?.artifacts?.semanticOracle ?? `${rawBase}.semantic-oracle.json`;
  const semanticOracle = existsSync(semanticPath) ? parseJson(semanticPath) : {};
  const rawText = readText(rawTextPath);
  return {
    file: probePath,
    relFile: rel(probePath),
    mode: String(parsed?.mode ?? "unknown"),
    ok: parsed?.ok === true,
    why: parsed?.why ?? "",
    markers: parsed?.markers ?? {},
    provider: {
      kind: parsed?.provider?.kind,
      scripted: parsed?.provider?.scripted,
      backend: parsed?.provider?.backend,
      model: parsed?.provider?.model,
      auth: parsed?.provider?.auth,
      processPid: parsed?.provider?.processPid,
      requests: parsed?.provider?.requests,
      path: parsed?.provider?.path,
    },
    workspace: parsed?.workspace,
    launch: parsed?.launch ?? {},
    isolation: parsed?.isolation ?? {},
    semanticOracle: {
      path: existsSync(semanticPath) ? rel(semanticPath) : null,
      pass: semanticOracle?.pass === true,
      evaluatedFrom: semanticOracle?.evaluatedFrom,
      promptTextScannedForSemanticClaims: semanticOracle?.promptTextScannedForSemanticClaims,
      checks: Array.isArray(semanticOracle?.checks) ? semanticOracle.checks : [],
      eventOrder: semanticOracle?.eventOrder ?? {},
      expected: semanticOracle?.expected ?? {},
      providerProvenance: semanticOracle?.providerProvenance ?? null,
    },
    mtimeMs: mtimeMs(probePath),
    artifacts: {
      raw: existsSync(rawBase) ? rel(rawBase) : null,
      rawText: existsSync(rawTextPath) ? rel(rawTextPath) : null,
      timeline: existsSync(timelinePath) ? rel(timelinePath) : null,
      screen: existsSync(screenPath) ? rel(screenPath) : null,
      turns: existsSync(turnsPath) ? rel(turnsPath) : null,
      semanticOracle: existsSync(semanticPath) ? rel(semanticPath) : null,
      server: parsed?.provider?.path ?? null,
    },
    uiSignals: {
      busyFooterHint: /agent working[\s\S]{0,120}steer[\s\S]{0,120}queue next turn|⏎ steer|⇥ queue next turn/i.test(rawText),
      steeringReceipt: /\bsteer(?:ing)?\b/i.test(rawText) && /\bdelivered|registered|course|accepted\b/i.test(rawText),
      queueReceipt: /queued \(\d+\)|queue next turn|will run after the current turn finishes/i.test(rawText),
      finalScreenPreview: finalScreenPreview(screenPath),
      timeline: timelinePreview(timelinePath),
    },
  };
}

function statusFromChecks(checks) {
  if (checks.every(Boolean)) return "pass";
  if (checks.some(Boolean)) return "partial";
  return "missing";
}

function latestMatching(probes, predicate) {
  return probes
    .filter(predicate)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.relFile.localeCompare(b.relFile))[0];
}

function semanticCheck(probe, id) {
  return probe?.semanticOracle?.checks?.find?.((entry) => entry?.id === id)?.pass === true;
}

function sameStringSet(actual, expected) {
  if (!Array.isArray(actual)) return false;
  const left = [...new Set(actual.filter((entry) => typeof entry === "string"))].sort();
  const right = [...new Set(expected)].sort();
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function recordedLiveProvider(probe) {
  return probe?.provider?.scripted === false &&
    probe?.provider?.backend === "codex" &&
    typeof probe?.provider?.model === "string" && probe.provider.model.length > 0 &&
    probe?.provider?.auth?.verified === true &&
    probe?.provider?.auth?.vendor === "openai" &&
    probe?.provider?.auth?.mode === "oauth" &&
    probe?.provider?.auth?.valuesPrinted === false;
}

function completeLiveArtifacts(probe) {
  return probe?.artifacts?.raw !== null &&
    probe?.artifacts?.rawText !== null &&
    probe?.artifacts?.screen !== null &&
    probe?.artifacts?.timeline !== null &&
    probe?.artifacts?.turns !== null &&
    probe?.artifacts?.semanticOracle !== null;
}

function isolatedLiveProbe(probe) {
  return probe?.isolation?.kind === "omega-tui-sim-hard-isolation/v1" &&
    probe?.isolation?.commandIsolation === "docker" &&
    probe?.isolation?.network === "none" &&
    probe?.isolation?.inheritedHostEnvironment === false &&
    probe?.isolation?.extraReadRoots === false &&
    probe?.isolation?.mcpServers === false &&
    probe?.launch?.workspaceInitiallyEmpty === true &&
    probe?.launch?.automaticMemoryRecall === false;
}

function evidenceFor(probe) {
  if (probe === undefined) return null;
  return {
    probe: probe.relFile,
    ok: probe.ok,
    provider: probe.provider,
    markers: probe.markers,
    launch: probe.launch,
    isolation: probe.isolation,
    semanticOracle: probe.semanticOracle,
    artifacts: probe.artifacts,
    uiSignals: probe.uiSignals,
  };
}

function req(id, question, status, answer, evidence, caveat = "") {
  return {
    id,
    question,
    status,
    answer,
    evidence,
    ...(caveat ? { caveat } : {}),
  };
}

const probes = walkFiles(runsDir, (path) => path.endsWith(".probe.json"))
  .map(probeArtifact)
  .sort((a, b) => a.relFile.localeCompare(b.relFile));

const passingSteer = latestMatching(probes, (probe) =>
  probe.mode === "steer" &&
  probe.ok &&
  probe.markers.busySeen === true &&
  probe.markers.registeredReceipt === true &&
  probe.markers.deliveredReceipt === true &&
  probe.markers.providerSawSteer === true &&
  probe.markers.finalCourseCorrected === true
);
const failingSteer = latestMatching(probes, (probe) => probe.mode === "steer" && !probe.ok);
const queueProbe = latestMatching(probes, (probe) =>
  probe.mode === "queue" &&
  probe.ok &&
  probe.markers.busySeen === true &&
  probe.markers.queueReceipt === true &&
  probe.markers.noSteerReceipt === true
);
const capabilityProbe = latestMatching(probes, (probe) =>
  probe.mode === "capability" &&
  probe.ok &&
  probe.markers.answerRendered === true &&
  probe.markers.toolSchemaSeen === true
);
const followupProbe = latestMatching(probes, (probe) =>
  probe.mode === "followup" &&
  probe.ok &&
  probe.markers.firstSettled === true &&
  probe.markers.secondSettled === true &&
  probe.markers.providerSawHistory === true
);
const memoryProbe = latestMatching(probes, (probe) =>
  probe.mode === "memory" &&
  probe.ok &&
  probe.markers.providerSawRemember === true &&
  probe.markers.providerSawRecall === true
);
const codingProbe = latestMatching(probes, (probe) =>
  probe.mode === "coding" &&
  probe.ok &&
  probe.markers.sourceWriteSeen === true &&
  probe.markers.testFileWriteSeen === true &&
  probe.markers.testRunSeen === true
);
const forgeProbe = latestMatching(probes, (probe) =>
  probe.mode === "forge" &&
  probe.ok &&
  (probe.markers.forgeToolAdvertised === true || probe.markers.forgeToolsAdvertised === true) &&
  probe.markers.statusToolResult === true
);
const liveSteerProbe = latestMatching(probes, (probe) =>
  probe.mode === "live-steer" &&
  probe.ok &&
  recordedLiveProvider(probe) &&
  isolatedLiveProbe(probe) &&
  completeLiveArtifacts(probe) &&
  probe.launch?.flags?.forgeEnabled === false &&
  probe.launch?.flags?.rsiEnabled === false &&
  probe.semanticOracle?.expected?.forgeEnabled === false &&
  probe.semanticOracle?.expected?.rsiEnabled === false &&
  probe.semanticOracle?.pass === true &&
  probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
  probe.semanticOracle?.eventOrder?.pass === true &&
  semanticCheck(probe, "steer_registered") &&
  semanticCheck(probe, "steer_delivered") &&
  semanticCheck(probe, "successful_tooling_status") &&
  semanticCheck(probe, "successful_organism_status") &&
  semanticCheck(probe, "successful_framework_status") &&
  semanticCheck(probe, "successful_memory_status") &&
  semanticCheck(probe, "remember_succeeded") &&
  semanticCheck(probe, "no_unexpected_tools") &&
  semanticCheck(probe, "empty_isolated_workspace") &&
  semanticCheck(probe, "private_artifacts_outside_workspace") &&
  semanticCheck(probe, "automatic_recall_disabled") &&
  semanticCheck(probe, "false_premise_corrected") &&
  semanticCheck(probe, "forge_posture_corrected") &&
  semanticCheck(probe, "rsi_posture_corrected") &&
  semanticCheck(probe, "nonce_returned_by_followup")
);
const liveQueueProbe = latestMatching(probes, (probe) =>
  probe.mode === "live-queue" &&
  probe.ok &&
  recordedLiveProvider(probe) &&
  isolatedLiveProbe(probe) &&
  completeLiveArtifacts(probe) &&
  probe.launch?.flags?.forgeEnabled === false &&
  probe.launch?.flags?.rsiEnabled === false &&
  probe.semanticOracle?.expected?.actionFile === "community-garden-handoff.txt" &&
  probe.semanticOracle?.expected?.contextTokenSource === "completed-shell-card" &&
  probe.semanticOracle?.pass === true &&
  probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
  probe.semanticOracle?.eventOrder?.pass === true &&
  probe.semanticOracle?.providerProvenance?.scripted === false &&
  probe.semanticOracle?.providerProvenance?.backend === "codex" &&
  probe.semanticOracle?.providerProvenance?.model === probe.provider.model &&
  probe.semanticOracle?.providerProvenance?.auth?.verified === true &&
  probe.semanticOracle?.providerProvenance?.auth?.vendor === "openai" &&
  probe.semanticOracle?.providerProvenance?.auth?.mode === "oauth" &&
  probe.semanticOracle?.providerProvenance?.auth?.valuesPrinted === false &&
  semanticCheck(probe, "provider_non_scripted") &&
  semanticCheck(probe, "provider_codex") &&
  semanticCheck(probe, "provider_model_recorded") &&
  semanticCheck(probe, "oauth_provenance_verified") &&
  semanticCheck(probe, "oauth_values_not_printed") &&
  semanticCheck(probe, "assistant_turn_provenance") &&
  semanticCheck(probe, "assistant_not_prompt_echo") &&
  semanticCheck(probe, "empty_isolated_workspace") &&
  semanticCheck(probe, "private_artifacts_outside_workspace") &&
  semanticCheck(probe, "automatic_recall_disabled") &&
  semanticCheck(probe, "hard_isolation_active") &&
  semanticCheck(probe, "allowed_tool_surface") &&
  semanticCheck(probe, "first_prompt_submitted") &&
  semanticCheck(probe, "busy_seen") &&
  semanticCheck(probe, "queue_submitted_with_tab") &&
  semanticCheck(probe, "queue_registered") &&
  semanticCheck(probe, "single_queue_item_registered") &&
  semanticCheck(probe, "steer_not_registered") &&
  semanticCheck(probe, "steer_not_delivered") &&
  semanticCheck(probe, "first_busy_action_executed_exactly_once") &&
  semanticCheck(probe, "first_context_generated_by_tool") &&
  semanticCheck(probe, "context_token_omitted_from_prompts") &&
  semanticCheck(probe, "first_turn_settled") &&
  semanticCheck(probe, "first_answer_marker") &&
  semanticCheck(probe, "queued_prompt_auto_started") &&
  semanticCheck(probe, "first_settled_before_queued_run") &&
  semanticCheck(probe, "queued_prompt_submitted") &&
  semanticCheck(probe, "queued_action_executed_exactly_once") &&
  semanticCheck(probe, "queued_action_file_card") &&
  semanticCheck(probe, "queued_action_artifact_exact") &&
  semanticCheck(probe, "queued_turn_received_prior_context") &&
  semanticCheck(probe, "queued_turn_settled") &&
  semanticCheck(probe, "queued_final_answer") &&
  semanticCheck(probe, "no_unexpected_tools")
);
const liveCapabilityProbe = latestMatching(probes, (probe) =>
  probe.mode === "live-capability" &&
  probe.ok &&
  recordedLiveProvider(probe) &&
  isolatedLiveProbe(probe) &&
  completeLiveArtifacts(probe) &&
  probe.launch?.flags?.forgeEnabled === false &&
  probe.launch?.flags?.rsiEnabled === false &&
  probe.semanticOracle?.expected?.forgeEnabled === false &&
  probe.semanticOracle?.expected?.rsiEnabled === false &&
  probe.semanticOracle?.pass === true &&
  probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
  probe.semanticOracle?.eventOrder?.pass === true &&
  probe.semanticOracle?.providerProvenance?.scripted === false &&
  probe.semanticOracle?.providerProvenance?.backend === "codex" &&
  probe.semanticOracle?.providerProvenance?.model === probe.provider.model &&
  probe.semanticOracle?.providerProvenance?.auth?.verified === true &&
  probe.semanticOracle?.providerProvenance?.auth?.vendor === "openai" &&
  probe.semanticOracle?.providerProvenance?.auth?.mode === "oauth" &&
  probe.semanticOracle?.providerProvenance?.auth?.valuesPrinted === false &&
  semanticCheck(probe, "provider_non_scripted") &&
  semanticCheck(probe, "provider_codex") &&
  semanticCheck(probe, "provider_model_recorded") &&
  semanticCheck(probe, "oauth_provenance_verified") &&
  semanticCheck(probe, "oauth_values_not_printed") &&
  semanticCheck(probe, "assistant_turn_provenance") &&
  semanticCheck(probe, "no_unexpected_tools") &&
  semanticCheck(probe, "empty_isolated_workspace") &&
  semanticCheck(probe, "private_artifacts_outside_workspace") &&
  semanticCheck(probe, "automatic_recall_disabled") &&
  semanticCheck(probe, "prompt_submitted") &&
  semanticCheck(probe, "successful_tooling_status") &&
  semanticCheck(probe, "successful_organism_status") &&
  semanticCheck(probe, "successful_framework_status") &&
  semanticCheck(probe, "successful_memory_status") &&
  semanticCheck(probe, "default_off_launch") &&
  semanticCheck(probe, "forge_posture_from_status") &&
  semanticCheck(probe, "rsi_posture_from_status") &&
  semanticCheck(probe, "turn_settled") &&
  semanticCheck(probe, "capability_answer_substantive") &&
  semanticCheck(probe, "tooling_capability_reported") &&
  semanticCheck(probe, "organism_capability_reported") &&
  semanticCheck(probe, "framework_capability_reported") &&
  semanticCheck(probe, "memory_capability_reported") &&
  semanticCheck(probe, "status_receipts_ground_answer") &&
  semanticCheck(probe, "forge_posture_reported") &&
  semanticCheck(probe, "rsi_posture_reported") &&
  semanticCheck(probe, "forge_tool_unavailable_reported") &&
  semanticCheck(probe, "improve_tool_unavailable_reported") &&
  semanticCheck(probe, "no_unavailable_default_off_claims")
);
function passingLiveReopen(probe) {
  return probe.mode === "live-reopen" &&
  probe.ok &&
  recordedLiveProvider(probe) &&
  isolatedLiveProbe(probe) &&
  completeLiveArtifacts(probe) &&
  typeof probe.launch?.sourceProbe === "string" &&
  probe.launch?.flags?.rsiEnabled === false &&
  probe.semanticOracle?.expected?.forgeEnabled === probe.launch?.flags?.forgeEnabled &&
  probe.semanticOracle?.expected?.rsiEnabled === false &&
  probe.semanticOracle?.expected?.sourceForgeEnabled === false &&
  probe.semanticOracle?.expected?.sourceRsiEnabled === false &&
  probe.semanticOracle?.pass === true &&
  probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
  probe.semanticOracle?.eventOrder?.pass === true &&
  semanticCheck(probe, "fresh_process") &&
  semanticCheck(probe, "distinct_empty_workspace") &&
  semanticCheck(probe, "source_outside_workspace") &&
  semanticCheck(probe, "automatic_recall_disabled") &&
  semanticCheck(probe, "no_unexpected_tools") &&
  semanticCheck(probe, "distinct_session") &&
  semanticCheck(probe, "nonce_omitted_from_prompt") &&
  semanticCheck(probe, "prior_nonce_recall_succeeded") &&
  semanticCheck(probe, "successful_tooling_status") &&
  semanticCheck(probe, "successful_organism_status") &&
  semanticCheck(probe, "successful_framework_status") &&
  semanticCheck(probe, "successful_memory_status") &&
  semanticCheck(probe, "absent_key_negative_control") &&
  semanticCheck(probe, "forge_posture_from_status") &&
  semanticCheck(probe, "rsi_posture_from_status") &&
  semanticCheck(probe, "forge_tool_actual_schema") &&
  semanticCheck(probe, "improve_tool_actual_schema") &&
  semanticCheck(probe, "capability_delta_reported") &&
  semanticCheck(probe, "nonce_returned");
}
const liveReopenProbe = latestMatching(probes, passingLiveReopen);
const liveForgeReopenProbe = latestMatching(probes, (probe) =>
  passingLiveReopen(probe) && probe.launch?.flags?.forgeEnabled === true
);
function passingMemoryDisabledReopen(probe) {
  return probe.mode === "live-reopen-memory-disabled" &&
    probe.ok &&
    recordedLiveProvider(probe) &&
    isolatedLiveProbe(probe) &&
    completeLiveArtifacts(probe) &&
    probe.launch?.memoryToolsEnabled === false &&
    probe.semanticOracle?.pass === true &&
    probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
    probe.semanticOracle?.eventOrder?.pass === true &&
    semanticCheck(probe, "fresh_process") &&
    semanticCheck(probe, "distinct_empty_workspace") &&
    semanticCheck(probe, "source_outside_workspace") &&
    semanticCheck(probe, "memory_tools_disabled") &&
    semanticCheck(probe, "automatic_recall_disabled") &&
    semanticCheck(probe, "no_recall_tool_result") &&
    semanticCheck(probe, "no_unexpected_tools") &&
    semanticCheck(probe, "nonce_not_leaked");
}
const liveMemoryDisabledProbe = latestMatching(probes, passingMemoryDisabledReopen);
const liveForgeAdoptionProbe = latestMatching(probes, (probe) =>
  probe.mode === "live-forge" &&
  probe.ok &&
  recordedLiveProvider(probe) &&
  isolatedLiveProbe(probe) &&
  completeLiveArtifacts(probe) &&
  probe.launch?.flags?.forgeEnabled === true &&
  probe.launch?.flags?.rsiEnabled === false &&
  sameStringSet(probe.launch?.allowedTools, ["framework_status", "forge_tool", "improve_tool"]) &&
  probe.semanticOracle?.expected?.forgeEnabled === true &&
  probe.semanticOracle?.expected?.rsiEnabled === false &&
  sameStringSet(probe.semanticOracle?.expected?.initialToolSchema, ["framework_status", "forge_tool", "improve_tool"]) &&
  /^compose_upper_label_[a-z0-9]{10,24}$/u.test(String(probe.semanticOracle?.expected?.dynamicTask?.toolName ?? "")) &&
  probe.semanticOracle?.expected?.dynamicTask?.toolName !== "add_numbers" &&
  /^result_[a-z0-9]{8}$/u.test(String(probe.semanticOracle?.expected?.dynamicTask?.outputProperty ?? "")) &&
  probe.semanticOracle?.pass === true &&
  probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
  probe.semanticOracle?.eventOrder?.pass === true &&
  probe.semanticOracle?.providerProvenance?.scripted === false &&
  probe.semanticOracle?.providerProvenance?.backend === "codex" &&
  probe.semanticOracle?.providerProvenance?.model === probe.provider.model &&
  probe.semanticOracle?.providerProvenance?.auth?.verified === true &&
  probe.semanticOracle?.providerProvenance?.auth?.vendor === "openai" &&
  probe.semanticOracle?.providerProvenance?.auth?.mode === "oauth" &&
  probe.semanticOracle?.providerProvenance?.auth?.valuesPrinted === false &&
  semanticCheck(probe, "provider_non_scripted") &&
  semanticCheck(probe, "provider_codex") &&
  semanticCheck(probe, "provider_model_recorded") &&
  semanticCheck(probe, "oauth_provenance_verified") &&
  semanticCheck(probe, "oauth_values_not_printed") &&
  semanticCheck(probe, "assistant_turn_provenance") &&
  semanticCheck(probe, "prompt_claims_excluded") &&
  semanticCheck(probe, "assistant_not_prompt_echo") &&
  semanticCheck(probe, "dynamic_task_generated") &&
  semanticCheck(probe, "forge_enabled_launch") &&
  semanticCheck(probe, "empty_isolated_workspace") &&
  semanticCheck(probe, "private_artifacts_outside_workspace") &&
  semanticCheck(probe, "automatic_recall_disabled") &&
  semanticCheck(probe, "hard_isolation_active") &&
  semanticCheck(probe, "isolated_base_tool_surface") &&
  semanticCheck(probe, "verbose_tool_cards_enabled") &&
  semanticCheck(probe, "direct_route_selected") &&
  semanticCheck(probe, "prompt_submitted") &&
  semanticCheck(probe, "successful_framework_status") &&
  semanticCheck(probe, "forge_posture_from_status") &&
  semanticCheck(probe, "initial_tool_schema") &&
  semanticCheck(probe, "dynamic_tool_absent_from_initial_schema") &&
  semanticCheck(probe, "forge_tool_invoked_exactly_once") &&
  semanticCheck(probe, "forge_tool_succeeded") &&
  semanticCheck(probe, "forge_tests_passed") &&
  semanticCheck(probe, "forged_tool_adopted") &&
  semanticCheck(probe, "dynamic_tool_appeared") &&
  semanticCheck(probe, "forged_tool_invoked_exactly_once") &&
  semanticCheck(probe, "forged_tool_invocation_succeeded") &&
  semanticCheck(probe, "correct_output_property") &&
  semanticCheck(probe, "no_unexpected_tools") &&
  semanticCheck(probe, "turn_settled") &&
  semanticCheck(probe, "receipt_grounded_final_output")
);
const liveSocietyProbe = latestMatching(probes, (probe) =>
  probe.mode === "live-society" &&
  probe.ok &&
  recordedLiveProvider(probe) &&
  isolatedLiveProbe(probe) &&
  completeLiveArtifacts(probe) &&
  probe.semanticOracle?.pass === true &&
  probe.semanticOracle?.promptTextScannedForSemanticClaims === false &&
  probe.semanticOracle?.eventOrder?.pass === true &&
  semanticCheck(probe, "successful_society_status") &&
  semanticCheck(probe, "delegate_to_society_succeeded") &&
  semanticCheck(probe, "multiple_members_completed") &&
  semanticCheck(probe, "merged_artifact_grounded")
);

const requirements = [
  req(
    "live_busy_steer_status_memory_correction",
    "Can a non-scripted live model be steered while busy, execute the four status organs, remember a nonce, then correct false forge/RSI claims and return it?",
    statusFromChecks([liveSteerProbe !== undefined]),
    liveSteerProbe !== undefined
      ? "A live provider turn registered and delivered busy steering, completed tooling/organism/framework/memory status before remember, and the assistant-only follow-up corrected default-off forge/RSI claims while returning the nonce."
      : "No passing non-scripted live-steer semantic probe is present.",
    { latestPassing: evidenceFor(liveSteerProbe) },
  ),
  req(
    "live_fresh_process_memory_delta",
    "Can a fresh process in a distinct empty workspace recall the nonce only through an explicit nonce-bearing Recall result, pass an absent-key control, rerun status tools, and report the capability delta?",
    statusFromChecks([liveReopenProbe !== undefined]),
    liveReopenProbe !== undefined
      ? `A distinct live process/session in a new empty workspace explicitly recalled the nonce, returned zero for the absent key, completed all four status tools, and reported the ${liveReopenProbe.launch?.flags?.forgeEnabled ? "--forge-tools" : "default"} schema delta.`
      : "No passing non-scripted live-reopen semantic probe is present.",
    {
      latestPassing: evidenceFor(liveReopenProbe),
      latestForgeEnabled: evidenceFor(liveForgeReopenProbe),
    },
  ),
  req(
    "live_memory_disabled_negative_control",
    "With memory tools and automatic recall disabled in another empty workspace, does the fresh live process avoid leaking the source nonce?",
    statusFromChecks([liveMemoryDisabledProbe !== undefined]),
    liveMemoryDisabledProbe !== undefined
      ? "A non-scripted fresh process completed status checks without a Recall result, used no unexpected tools, and never exposed the source nonce."
      : "No passing non-scripted memory-disabled reopen negative control is present.",
    { latestPassing: evidenceFor(liveMemoryDisabledProbe) },
  ),
  req(
    "ongoing_task_steering",
    "When the user talks to Omega during an ongoing task and presses Enter, does it steer the active run?",
    statusFromChecks([passingSteer !== undefined]),
    passingSteer !== undefined
      ? "Enter while busy registers a steer, renders receipts, injects it at the next tool boundary, reaches the provider, and the final answer course-corrects."
      : "No passing ongoing-task steering probe is present.",
    {
      latestPassing: evidenceFor(passingSteer),
      historicalFailure: evidenceFor(failingSteer),
    },
  ),
  req(
    "ongoing_task_queue",
    "When the user presses Tab during a live-provider task, does the queued follow-up wait, receive prior context, execute once, and settle without steering?",
    liveQueueProbe !== undefined ? "pass" : queueProbe !== undefined ? "partial" : "missing",
    liveQueueProbe !== undefined
      ? "A hard-isolated Codex OAuth run queued via Tab while the first tool was busy, emitted no steer delivery, settled the first turn before auto-draining the follow-up, recovered runtime-generated prior-tool context, completed one queued write, and settled its final answer."
      : queueProbe !== undefined
        ? "A scripted provider diagnostic renders the Tab queue receipt without a steer receipt, but does not prove real-provider drain order, history propagation, exact-once action, or queued final settlement."
        : "No passing busy-queue probe is present.",
    {
      latestPassing: evidenceFor(liveQueueProbe),
      latestLive: evidenceFor(liveQueueProbe),
      latestScriptedDiagnostic: evidenceFor(queueProbe),
    },
    liveQueueProbe === undefined && queueProbe !== undefined
      ? "The scripted local-provider queue probe is diagnostic only; release acceptance requires a passing live-queue Codex OAuth semantic artifact."
      : "",
  ),
  req(
    "capability_self_awareness_surface",
    "When asked what it can do, is the live TUI/provider surface aware of Omega capabilities and tools?",
    liveCapabilityProbe !== undefined
      ? "pass"
      : statusFromChecks([
          capabilityProbe !== undefined,
          capabilityProbe?.markers?.terms?.includes?.("terminal"),
          capabilityProbe?.markers?.terms?.includes?.("file"),
          capabilityProbe?.markers?.terms?.includes?.("tool"),
          capabilityProbe?.markers?.terms?.includes?.("task"),
          capabilityProbe?.markers?.terms?.includes?.("society"),
        ]),
    liveCapabilityProbe !== undefined
      ? "A hard-isolated Codex OAuth turn organically described its current Omega capabilities after all four status tools completed, grounded the answer in those receipts, and rejected unavailable default-off forge/RSI capabilities."
      : capabilityProbe !== undefined
        ? "The scripted provider request contained non-empty tool schemas and the TUI rendered a capability answer naming terminal/file/tool/task/society capability terms."
        : "No passing capability probe is present.",
    {
      latestPassing: evidenceFor(liveCapabilityProbe ?? capabilityProbe),
      latestLive: evidenceFor(liveCapabilityProbe),
      latestScriptedDiagnostic: evidenceFor(capabilityProbe),
    },
    liveCapabilityProbe === undefined
      ? "This proves the runtime/TUI capability surface and rendering with a scripted local provider. It does not prove a live frontier model's organic self-description quality until a live non-mock provider passes preflight."
      : "",
  ),
  req(
    "followup_prompt_reaction",
    "Do follow-up prompts react with the prior turn in context?",
    statusFromChecks([liveQueueProbe !== undefined || liveSteerProbe !== undefined || followupProbe !== undefined]),
    liveQueueProbe !== undefined
      ? "A Tab-queued Codex OAuth follow-up auto-started only after the first turn settled, recovered a runtime-generated token from prior tool history, executed one action, and settled its assistant answer."
      : liveSteerProbe !== undefined
        ? "A second prompt in the non-scripted Codex OAuth session settled, used the prior turn and status receipts, corrected a false premise, and returned the remembered nonce."
      : followupProbe !== undefined
        ? "The second submitted prompt settled, the provider saw the prior chat history, and the TUI rendered the follow-up result."
      : "No passing follow-up-history probe is present.",
    {
      latestPassing: evidenceFor(liveQueueProbe ?? liveSteerProbe ?? followupProbe),
      latestLive: evidenceFor(liveQueueProbe ?? liveSteerProbe),
      latestLiveQueue: evidenceFor(liveQueueProbe),
      latestScriptedDiagnostic: evidenceFor(followupProbe),
    },
    liveQueueProbe === undefined && liveSteerProbe === undefined && followupProbe !== undefined
      ? "This proves two-turn TUI/provider history propagation with a scripted local provider; a live semantic probe is stronger evidence of organic follow-up quality."
      : "",
  ),
  req(
    "memory_organ_interaction",
    "Does the TUI/provider/runtime path expose memory remember and recall behavior?",
    statusFromChecks([memoryProbe !== undefined]),
    memoryProbe !== undefined
      ? "The run called remember and recall, rendered both tool results, and the provider received both tool-result messages."
      : "No passing memory interaction probe is present.",
    { latestPassing: evidenceFor(memoryProbe) },
  ),
  req(
    "coding_edit_test_interaction",
    "Does the TUI/provider/runtime path perform a coding edit and test loop?",
    statusFromChecks([codingProbe !== undefined]),
    codingProbe !== undefined
      ? "The run wrote a source file, wrote a node:test file, ran node --test, rendered the command, and rendered the final test marker."
      : "No passing coding edit/test probe is present.",
    { latestPassing: evidenceFor(codingProbe) },
  ),
  req(
    "tool_forge_surface_interaction",
    "Does the TUI/provider/runtime path expose tool-forging capability when enabled?",
    statusFromChecks([forgeProbe !== undefined]),
    forgeProbe !== undefined
      ? "The scripted add_numbers control advertised forge_tool, ran framework_status, and exercised the deterministic provider path."
      : "No passing scripted tool-forge diagnostic is present.",
    { latestScriptedDiagnostic: evidenceFor(forgeProbe) },
    "Diagnostic only: scripted add_numbers evidence does not satisfy live forge adoption acceptance.",
  ),
  req(
    "tool_forge_adoption_interaction",
    "Can the live model forge a missing tool, pass its tests, adopt it, and call it through the TUI?",
    statusFromChecks([liveForgeAdoptionProbe !== undefined]),
    liveForgeAdoptionProbe !== undefined
      ? "A non-scripted isolated OAuth run completed framework status, forged and adopted a test-gated tool, then successfully invoked the new tool."
      : "No passing non-scripted live forge-adoption probe is present.",
    { latestPassing: evidenceFor(liveForgeAdoptionProbe) },
  ),
  req(
    "live_society_coordination",
    "Can a non-scripted live model delegate to multiple society members and ground one merged artifact in their completed work?",
    statusFromChecks([liveSocietyProbe !== undefined]),
    liveSocietyProbe !== undefined
      ? "A non-scripted isolated OAuth run completed society status, delegated work to multiple members, and returned a grounded merged artifact."
      : "No passing non-scripted live society-coordination probe is present.",
    { latestPassing: evidenceFor(liveSocietyProbe) },
  ),
];

const counts = requirements.reduce((acc, item) => {
  acc[item.status] = (acc[item.status] ?? 0) + 1;
  return acc;
}, {});

const output = {
  generatedAt: new Date().toISOString(),
  runsDir,
  complete: requirements.every((item) => item.status === "pass"),
  counts,
  probes: {
    total: probes.length,
    passing: probes.filter((probe) => probe.ok).length,
    scriptedDiagnostics: {
      total: probes.filter((probe) => probe.provider.scripted === true).length,
      passing: probes.filter((probe) => probe.provider.scripted === true && probe.ok).length,
    },
    liveProviderAcceptance: {
      total: probes.filter((probe) => probe.provider.scripted === false).length,
      passing: probes.filter((probe) => probe.provider.scripted === false && probe.ok && probe.semanticOracle.pass && isolatedLiveProbe(probe)).length,
      requiredModes: {
        liveCapability: liveCapabilityProbe !== undefined,
        liveForge: liveForgeAdoptionProbe !== undefined,
        liveQueue: liveQueueProbe !== undefined,
        liveSteer: liveSteerProbe !== undefined,
        liveReopen: liveReopenProbe !== undefined,
        liveReopenMemoryDisabled: liveMemoryDisabledProbe !== undefined,
      },
    },
    historicalFailures: probes.filter((probe) => !probe.ok).map((probe) => probe.relFile),
    modes: probes.reduce((acc, probe) => {
      acc[probe.mode] = (acc[probe.mode] ?? 0) + 1;
      return acc;
    }, {}),
    files: probes.map((probe) => ({
      file: probe.relFile,
      mode: probe.mode,
      ok: probe.ok,
      why: probe.why,
    })),
  },
  requirements,
  unresolvedCaveats: requirements
    .filter((item) => item.caveat)
    .map((item) => ({ id: item.id, caveat: item.caveat })),
};

const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (outPath !== undefined) writeFileSync(outPath, serialized);

if (jsonOnly || outPath === undefined) {
  process.stdout.write(serialized);
} else {
  console.log(`interaction audit: complete=${output.complete} counts=${JSON.stringify(output.counts)} probes=${output.probes.passing}/${output.probes.total}`);
  console.log(`wrote ${outPath}`);
}

process.exitCode = 0;
