import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const auditPath = resolve(here, "interaction-audit.mjs");
const auditForgeTask = {
  id: "live-forge-a1b2c3d4e5f6a7b8",
  capability: "compose_upper_label_a1b2c3d4e5f6a7b8",
  toolName: "compose_upper_label_a1b2c3d4e5f6a7b8",
  outputProperty: "result_e5f6a7b8",
  input: { prefix: "plot-a1b2c", label: "seed-3d4e5" },
  expectedOutput: "PLOT-A1B2C::SEED-3D4E5",
};

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeLiveProbe(root, name, mode, checkIds, flags, scripted = false) {
  const raw = join(root, `${name}.raw`);
  writeFileSync(raw, "raw pty capture");
  writeFileSync(`${raw}.txt`, "stripped pty capture");
  writeJson(`${raw}.screen.json`, { final: { lines: ["ready"] } });
  writeJson(`${raw}.timeline.json`, { summary: { actionCount: 6, actionsPreview: [] }, events: [] });
  writeJson(`${raw}.turns.json`, {
    mode,
    turns: [{ finalAnswer: `${mode} assistant-only answer` }],
  });
  writeJson(`${raw}.semantic-oracle.json`, {
    version: 1,
    mode,
    pass: true,
    evaluatedFrom: "assistant-turn-slices-and-completed-tool-cards",
    promptTextScannedForSemanticClaims: false,
    expected: mode === "live-reopen"
      ? { ...flags, sourceForgeEnabled: false, sourceRsiEnabled: false }
      : mode === "live-forge"
        ? {
            ...flags,
            initialToolSchema: ["framework_status", "forge_tool", "improve_tool"],
            dynamicTask: auditForgeTask,
          }
      : mode === "live-queue"
        ? {
            ...flags,
            actionFile: "community-garden-handoff.txt",
            contextTokenSource: "completed-shell-card",
          }
        : flags,
    checks: checkIds.map((id) => ({ id, pass: true })),
    eventOrder: { pass: true, events: [{ id: "prompt", position: 1 }, { id: "answer", position: 2 }] },
    providerProvenance: {
      kind: "live-provider",
      scripted,
      backend: "codex",
      model: "gpt-test-live",
      auth: { verified: true, vendor: "openai", mode: "oauth", valuesPrinted: false },
    },
  });
  writeJson(`${raw}.probe.json`, {
    ok: true,
    mode,
    why: "probe-settled",
    out: raw,
    workspace: "/tmp/omega-live-audit-workspace",
    provider: {
      kind: "live-provider",
      scripted,
      backend: "codex",
      model: "gpt-test-live",
      auth: {
        verified: true,
        vendor: "openai",
        mode: "oauth",
        source: "stored",
        valuesPrinted: false,
        status: 0,
      },
      requests: null,
      path: null,
      processPid: mode === "live-steer" ? 1001 : 1002,
    },
    launch: {
      sessionId: mode === "live-steer" ? "session-a" : "session-b",
      flags,
      allowedTools: mode === "live-forge"
        ? ["framework_status", "forge_tool", "improve_tool"]
        : [],
      workspaceInitiallyEmpty: true,
      automaticMemoryRecall: false,
      sourceProbe: mode === "live-reopen" ? join(root, "steer.raw.probe.json") : null,
    },
    isolation: {
      kind: "omega-tui-sim-hard-isolation/v1",
      commandIsolation: "docker",
      network: "none",
      inheritedHostEnvironment: false,
      extraReadRoots: false,
      mcpServers: false,
    },
    semanticOracle: {
      path: `${raw}.semantic-oracle.json`,
      pass: true,
      evaluatedFrom: "assistant-turn-slices-and-completed-tool-cards",
      promptTextScannedForSemanticClaims: false,
    },
    markers: { semanticOraclePass: true },
  });
}

function writeScriptedCapability(root, name) {
  const raw = join(root, `${name}.raw`);
  writeFileSync(raw, "scripted capability raw capture");
  writeFileSync(`${raw}.txt`, "scripted capability text");
  writeJson(`${raw}.probe.json`, {
    ok: true,
    mode: "capability",
    why: "probe-settled",
    out: raw,
    workspace: "/tmp/omega-scripted-capability",
    provider: {
      kind: "local-openai-compatible",
      scripted: true,
      backend: "omega-tui-probe",
      model: "omega-tui-probe",
    },
    markers: {
      answerRendered: true,
      toolSchemaSeen: true,
      terms: ["terminal", "file", "tool", "task", "society"],
    },
  });
}

function writeScriptedQueue(root, name) {
  const raw = join(root, `${name}.raw`);
  writeFileSync(raw, "scripted queue raw capture");
  writeFileSync(`${raw}.txt`, "agent working \u00b7 \u21e5 queue next turn\n\u23f3 queued (1) \u2014 will run after the current turn finishes");
  writeJson(`${raw}.probe.json`, {
    ok: true,
    mode: "queue",
    why: "probe-settled",
    out: raw,
    workspace: "/tmp/omega-scripted-queue",
    provider: {
      kind: "local-openai-compatible",
      scripted: true,
      backend: "omega-tui-probe",
      model: "omega-tui-probe",
    },
    markers: {
      busySeen: true,
      queueReceipt: true,
      noSteerReceipt: true,
    },
  });
}

function writeScriptedForge(root, name) {
  const raw = join(root, `${name}.raw`);
  writeFileSync(raw, "scripted add_numbers forge control");
  writeFileSync(`${raw}.txt`, "Forge Tool add_numbers adopted and returned 12");
  writeJson(`${raw}.probe.json`, {
    ok: true,
    mode: "forge",
    why: "probe-settled",
    out: raw,
    workspace: "/tmp/omega-scripted-forge",
    provider: {
      kind: "local-openai-compatible",
      scripted: true,
      backend: "omega-tui-probe",
      model: "omega-tui-probe",
    },
    markers: {
      forgeToolAdvertised: true,
      forgeToolsAdvertised: true,
      statusToolResult: true,
      adoptedToolResult: true,
      forgedToolAdvertised: true,
      forgedToolInvocation: true,
    },
  });
}

test("interaction audit requires and exposes passing non-scripted live probe evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-interaction-audit-live-"));
  try {
    const steerChecks = [
      "steer_registered",
      "steer_delivered",
      "successful_tooling_status",
      "successful_organism_status",
      "successful_framework_status",
      "successful_memory_status",
      "remember_succeeded",
      "no_unexpected_tools",
      "empty_isolated_workspace",
      "private_artifacts_outside_workspace",
      "automatic_recall_disabled",
      "false_premise_corrected",
      "forge_posture_corrected",
      "rsi_posture_corrected",
      "nonce_returned_by_followup",
    ];
    writeLiveProbe(root, "steer", "live-steer", steerChecks, { forgeEnabled: false, rsiEnabled: false });
    writeLiveProbe(root, "steer-scripted", "live-steer", steerChecks, { forgeEnabled: false, rsiEnabled: false }, true);
    writeLiveProbe(root, "queue", "live-queue", [
      "provider_non_scripted",
      "provider_codex",
      "provider_model_recorded",
      "oauth_provenance_verified",
      "oauth_values_not_printed",
      "assistant_turn_provenance",
      "assistant_not_prompt_echo",
      "empty_isolated_workspace",
      "private_artifacts_outside_workspace",
      "automatic_recall_disabled",
      "hard_isolation_active",
      "allowed_tool_surface",
      "first_prompt_submitted",
      "busy_seen",
      "queue_submitted_with_tab",
      "queue_registered",
      "single_queue_item_registered",
      "steer_not_registered",
      "steer_not_delivered",
      "first_busy_action_executed_exactly_once",
      "first_context_generated_by_tool",
      "context_token_omitted_from_prompts",
      "first_turn_settled",
      "first_answer_marker",
      "queued_prompt_auto_started",
      "first_settled_before_queued_run",
      "queued_prompt_submitted",
      "queued_action_executed_exactly_once",
      "queued_action_file_card",
      "queued_action_artifact_exact",
      "queued_turn_received_prior_context",
      "queued_turn_settled",
      "queued_final_answer",
      "no_unexpected_tools",
    ], { forgeEnabled: false, rsiEnabled: false });
    writeScriptedCapability(root, "scripted-capability-newer");
    writeLiveProbe(root, "live-capability", "live-capability", [
      "provider_non_scripted",
      "provider_codex",
      "provider_model_recorded",
      "oauth_provenance_verified",
      "oauth_values_not_printed",
      "assistant_turn_provenance",
      "no_unexpected_tools",
      "empty_isolated_workspace",
      "private_artifacts_outside_workspace",
      "automatic_recall_disabled",
      "prompt_submitted",
      "successful_tooling_status",
      "successful_organism_status",
      "successful_framework_status",
      "successful_memory_status",
      "default_off_launch",
      "forge_posture_from_status",
      "rsi_posture_from_status",
      "turn_settled",
      "capability_answer_substantive",
      "tooling_capability_reported",
      "organism_capability_reported",
      "framework_capability_reported",
      "memory_capability_reported",
      "status_receipts_ground_answer",
      "forge_posture_reported",
      "rsi_posture_reported",
      "forge_tool_unavailable_reported",
      "improve_tool_unavailable_reported",
      "no_unavailable_default_off_claims",
    ], { forgeEnabled: false, rsiEnabled: false });
    writeLiveProbe(root, "reopen", "live-reopen", [
      "fresh_process",
      "distinct_empty_workspace",
      "source_outside_workspace",
      "automatic_recall_disabled",
      "no_unexpected_tools",
      "distinct_session",
      "nonce_omitted_from_prompt",
      "prior_nonce_recall_succeeded",
      "successful_tooling_status",
      "successful_organism_status",
      "successful_framework_status",
      "successful_memory_status",
      "absent_key_negative_control",
      "forge_posture_from_status",
      "rsi_posture_from_status",
      "forge_tool_actual_schema",
      "improve_tool_actual_schema",
      "capability_delta_reported",
      "nonce_returned",
    ], { forgeEnabled: true, rsiEnabled: false });
    writeLiveProbe(root, "live-forge", "live-forge", [
      "provider_non_scripted",
      "provider_codex",
      "provider_model_recorded",
      "oauth_provenance_verified",
      "oauth_values_not_printed",
      "assistant_turn_provenance",
      "prompt_claims_excluded",
      "assistant_not_prompt_echo",
      "dynamic_task_generated",
      "forge_enabled_launch",
      "empty_isolated_workspace",
      "private_artifacts_outside_workspace",
      "automatic_recall_disabled",
      "hard_isolation_active",
      "isolated_base_tool_surface",
      "verbose_tool_cards_enabled",
      "direct_route_selected",
      "prompt_submitted",
      "successful_framework_status",
      "forge_posture_from_status",
      "initial_tool_schema",
      "dynamic_tool_absent_from_initial_schema",
      "forge_tool_invoked_exactly_once",
      "forge_tool_succeeded",
      "forge_tests_passed",
      "forged_tool_adopted",
      "dynamic_tool_appeared",
      "forged_tool_invoked_exactly_once",
      "forged_tool_invocation_succeeded",
      "correct_output_property",
      "no_unexpected_tools",
      "turn_settled",
      "receipt_grounded_final_output",
    ], { forgeEnabled: true, rsiEnabled: false });

    const run = spawnSync(process.execPath, [auditPath, "--runs-dir", root, "--json"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    const steer = output.requirements.find((entry) => entry.id === "live_busy_steer_status_memory_correction");
    const reopen = output.requirements.find((entry) => entry.id === "live_fresh_process_memory_delta");
    const queue = output.requirements.find((entry) => entry.id === "ongoing_task_queue");
    const capability = output.requirements.find((entry) => entry.id === "capability_self_awareness_surface");
    const followup = output.requirements.find((entry) => entry.id === "followup_prompt_reaction");
    const forgeAdoption = output.requirements.find((entry) => entry.id === "tool_forge_adoption_interaction");
    const liveSociety = output.requirements.find((entry) => entry.id === "live_society_coordination");

    assert.equal(steer?.status, "pass");
    assert.match(steer?.evidence?.latestPassing?.probe ?? "", /steer\.raw\.probe\.json$/u);
    assert.equal(steer?.evidence?.latestPassing?.provider?.scripted, false);
    assert.equal(steer?.evidence?.latestPassing?.provider?.backend, "codex");
    assert.equal(steer?.evidence?.latestPassing?.provider?.model, "gpt-test-live");
    assert.equal(steer?.evidence?.latestPassing?.provider?.auth?.verified, true);
    assert.equal(steer?.evidence?.latestPassing?.provider?.auth?.valuesPrinted, false);
    assert.equal(steer?.evidence?.latestPassing?.semanticOracle?.promptTextScannedForSemanticClaims, false);
    assert.equal(reopen?.status, "pass");
    assert.equal(reopen?.evidence?.latestPassing?.launch?.flags?.forgeEnabled, true);
    assert.notEqual(reopen?.evidence?.latestForgeEnabled, null);
    assert.equal(queue?.status, "pass");
    assert.match(queue?.evidence?.latestPassing?.probe ?? "", /queue\.raw\.probe\.json$/u);
    assert.equal(queue?.evidence?.latestPassing?.provider?.scripted, false);
    assert.equal(queue?.evidence?.latestPassing?.provider?.auth?.mode, "oauth");
    assert.equal(queue?.evidence?.latestPassing?.semanticOracle?.expected?.contextTokenSource, "completed-shell-card");
    assert.equal(queue?.caveat, undefined);
    assert.equal(capability?.status, "pass");
    assert.match(capability?.evidence?.latestPassing?.probe ?? "", /live-capability\.raw\.probe\.json$/u);
    assert.equal(capability?.evidence?.latestPassing?.provider?.scripted, false);
    assert.equal(capability?.evidence?.latestPassing?.provider?.auth?.mode, "oauth");
    assert.equal(capability?.evidence?.latestLive?.semanticOracle?.providerProvenance?.backend, "codex");
    assert.equal(capability?.caveat, undefined);
    assert.equal(followup?.status, "pass");
    assert.match(followup?.evidence?.latestPassing?.probe ?? "", /queue\.raw\.probe\.json$/u);
    assert.equal(followup?.evidence?.latestPassing?.provider?.scripted, false);
    assert.equal(followup?.evidence?.latestLive?.semanticOracle?.pass, true);
    assert.equal(followup?.caveat, undefined);
    assert.equal(forgeAdoption?.status, "pass");
    assert.match(forgeAdoption?.evidence?.latestPassing?.probe ?? "", /live-forge\.raw\.probe\.json$/u);
    assert.equal(forgeAdoption?.evidence?.latestPassing?.provider?.scripted, false);
    assert.equal(forgeAdoption?.evidence?.latestPassing?.semanticOracle?.expected?.dynamicTask?.toolName, auditForgeTask.toolName);
    assert.equal(liveSociety?.status, "missing");
    assert.equal(output.complete, false);
    assert.equal(output.probes.liveProviderAcceptance.requiredModes.liveCapability, true);
    assert.equal(output.probes.liveProviderAcceptance.requiredModes.liveForge, true);
    assert.equal(output.probes.liveProviderAcceptance.requiredModes.liveQueue, true);
    assert.equal(output.unresolvedCaveats.some((entry) => entry.id === "capability_self_awareness_surface"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("interaction audit retains the scripted capability caveat when no live-capability probe passes", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-interaction-audit-scripted-capability-"));
  try {
    writeScriptedCapability(root, "scripted-capability");
    const run = spawnSync(process.execPath, [auditPath, "--runs-dir", root, "--json"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    const capability = output.requirements.find((entry) => entry.id === "capability_self_awareness_surface");

    assert.equal(capability?.status, "pass");
    assert.equal(capability?.evidence?.latestPassing?.provider?.scripted, true);
    assert.match(capability?.caveat ?? "", /scripted local provider/iu);
    assert.equal(output.probes.liveProviderAcceptance.requiredModes.liveCapability, false);
    assert.equal(output.unresolvedCaveats.some((entry) => entry.id === "capability_self_awareness_surface"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("interaction audit keeps a scripted queue probe diagnostic-only", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-interaction-audit-scripted-queue-"));
  try {
    writeScriptedQueue(root, "scripted-queue");
    const run = spawnSync(process.execPath, [auditPath, "--runs-dir", root, "--json"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    const queue = output.requirements.find((entry) => entry.id === "ongoing_task_queue");

    assert.equal(queue?.status, "partial");
    assert.equal(queue?.evidence?.latestPassing, null);
    assert.equal(queue?.evidence?.latestScriptedDiagnostic?.provider?.scripted, true);
    assert.match(queue?.caveat ?? "", /diagnostic only/iu);
    assert.equal(output.probes.liveProviderAcceptance.requiredModes.liveQueue, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("interaction audit keeps scripted add_numbers diagnostic-only for forge adoption", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-interaction-audit-scripted-forge-"));
  try {
    writeScriptedForge(root, "scripted-add-numbers");
    const run = spawnSync(process.execPath, [auditPath, "--runs-dir", root, "--json"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    const surface = output.requirements.find((entry) => entry.id === "tool_forge_surface_interaction");
    const adoption = output.requirements.find((entry) => entry.id === "tool_forge_adoption_interaction");

    assert.equal(surface?.status, "pass");
    assert.equal(surface?.evidence?.latestScriptedDiagnostic?.provider?.scripted, true);
    assert.match(surface?.caveat ?? "", /diagnostic only/iu);
    assert.equal(adoption?.status, "missing");
    assert.equal(adoption?.evidence?.latestPassing, null);
    assert.equal(output.probes.liveProviderAcceptance.requiredModes.liveForge, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
