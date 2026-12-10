import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  RCCP_RECEIPT_PROTOCOLS,
  buildActionLogEvent,
  evaluateRccpEvidence,
  extractJsonObjects,
  parseActionLog,
  scoreRccpArtifacts,
} from "./rccp-parser-oracle.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("hash-chained PTY actions reject a modified event", () => {
  let previousHash = "";
  const records = ["type", "submit"].map((phase, index) => {
    const record = buildActionLogEvent({ type: "pty_input", phase, dataBase64: Buffer.from(phase).toString("base64") }, index + 1, previousHash);
    previousHash = record.eventHash;
    return record;
  });
  const valid = records.map((record) => JSON.stringify(record)).join("\n");
  assert.equal(parseActionLog(valid).ok, true);

  const changed = structuredClone(records);
  changed[0].phase = "changed";
  const invalid = parseActionLog(changed.map((record) => JSON.stringify(record)).join("\n"));
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((entry) => entry.includes("hash mismatch")));
});

test("balanced JSON extraction finds nested receipts without depending on prose", () => {
  const protocol = RCCP_RECEIPT_PROTOCOLS.backgroundInspection;
  const text = `prefix ${JSON.stringify({ wrapper: { ok: true, protocol, tasks: [] } })} suffix`;
  const objects = extractJsonObjects(text).map((entry) => entry.value);
  assert.ok(objects.some((entry) => entry?.wrapper?.protocol === protocol));
  assert.ok(objects.some((entry) => entry?.protocol === protocol));
});

test("JSON extraction reconstructs terminal-soft-wrapped slash receipts", () => {
  const wrapped = [
    '  {"tasks":[{"id":"bg-1","task":"read-only ',
    '  probe","status":"running"}],"counts":{"total":1,"',
    '  running":1,"done":0}}',
  ].join("\n");
  const receipt = extractJsonObjects(wrapped).map((entry) => entry.value)
    .find((entry) => Array.isArray(entry?.tasks));

  assert.deepEqual(receipt, {
    tasks: [{ id: "bg-1", task: "read-only probe", status: "running" }],
    counts: { total: 1, running: 1, done: 0 },
  });
});

test("structural oracle accepts real-shaped receipts for all three conversation scenarios", () => {
  const fixture = artifactFixture("acceptance");
  const scored = scoreRccpArtifacts(fixture.input);
  assert.equal(scored.oracle.pass, true, failedChecks(scored.oracle));
  assert.equal(scored.oracle.promptTextUsedAsSemanticEvidence, false);
  assert.equal(scored.oracle.eventOrder.pass, true);
});

test("structural oracle rejects a callable-tool claim absent from the tooling receipt", () => {
  const fixture = artifactFixture("unsupported-tool");
  const scored = scoreRccpArtifacts(fixture.input);
  const evidence = {
    ...scored.evidence,
    turns: {
      ...scored.evidence.turns,
      capability: {
        ...scored.evidence.turns.capability,
        finalAnswer: JSON.stringify({
          callableTools: [...fixture.toolNames, `absent_${fixture.suffix}`],
          observedReceiptProtocols: fixture.statusProtocols,
          posture: { toolForge: false, recursiveSelfImprovement: false },
        }),
      },
    },
  };
  const oracle = evaluateRccpEvidence(evidence);
  assert.equal(oracle.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "reported_callable_tools_are_truthful")?.pass, false);
});

test("structural oracle deduplicates repaints, ignores historical cards, and accepts a protocol map", () => {
  const fixture = artifactFixture("real-renderings");
  const scored = scoreRccpArtifacts(fixture.input);
  const evidence = structuredClone(scored.evidence);
  const historical = evidence.turns.backgroundStatus.tools.completedCards[0];
  const current = evidence.turns.capability.tools.completedCards;
  evidence.turns.capability.tools.completedCards = [...current, ...current, historical];
  evidence.turns.capability.finalAnswer = "Grounded capability report follows the completed receipts.";

  const capabilityPair = evidence.finalSessionRecord.metadata.transcript.findIndex((entry) =>
    entry.role === "user" && entry.content === evidence.inputs.capability.text
  );
  const report = JSON.parse(evidence.finalSessionRecord.metadata.transcript[capabilityPair + 1].content);
  report.observedReceiptProtocols = Object.fromEntries(report.observedReceiptProtocols.map((protocol, index) => [`receipt${index + 1}`, protocol]));
  evidence.finalSessionRecord.metadata.transcript[capabilityPair + 1].content = JSON.stringify(report);

  const oracle = evaluateRccpEvidence(evidence);
  assert.equal(oracle.pass, true, failedChecks(oracle));
});

test("structural oracle fails closed instead of throwing when the capability turn is absent", () => {
  const fixture = artifactFixture("missing-capability");
  const scored = scoreRccpArtifacts(fixture.input);
  const evidence = {
    ...scored.evidence,
    turns: { ...scored.evidence.turns, capability: null },
  };

  const oracle = evaluateRccpEvidence(evidence);
  assert.equal(oracle.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "reported_posture_matches_framework_receipt")?.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "completed_omega_chat_tooling_status_tool_v0")?.pass, false);
});

test("structural oracle rejects missing or unhealthy exact terminal evidence", () => {
  const fixture = artifactFixture("unhealthy-terminal");
  const scored = scoreRccpArtifacts(fixture.input);
  const evidence = structuredClone(scored.evidence);
  evidence.exactScreen.ok = false;
  evidence.exactScreen.activeBuffer = "alternate";
  evidence.exactScreen.health.normalBufferRestored = false;

  const oracle = evaluateRccpEvidence(evidence);
  assert.equal(oracle.pass, false);
  assert.equal(oracle.checks.find((entry) => entry.id === "exact_terminal_screen_healthy")?.pass, false);
});

test("live conversational runner never injects synthetic bracketed-paste delimiters", () => {
  const source = readFileSync(resolve(here, "rccp-run-live-conversation.mjs"), "utf8");
  assert.doesNotMatch(source, /\\x1b\[20[01]~/u);
});

test("rescorer rebuilds a verdict and detects later raw-evidence tampering", () => {
  const fixture = artifactFixture("rescore");
  const root = mkdtempSync(resolve(tmpdir(), "omega-rccp-rescore-"));
  try {
    const files = {
      raw: "rccp.raw",
      actions: "rccp.actions.jsonl",
      spec: "rccp.spec.json",
      initialSession: "rccp.session-initial.json",
      finalSession: "rccp.session-final.json",
      isolation: "rccp.isolation.json",
      exactScreen: "rccp.raw.xterm.json",
      semanticOracle: "rccp.semantic-oracle.json",
    };
    writeFileSync(resolve(root, files.raw), fixture.input.raw);
    writeFileSync(resolve(root, files.actions), fixture.input.actionLogText);
    writeJson(resolve(root, files.spec), fixture.input.spec);
    writeJson(resolve(root, files.initialSession), fixture.input.initialSessionRecord);
    writeJson(resolve(root, files.finalSession), fixture.input.finalSessionRecord);
    writeJson(resolve(root, files.isolation), fixture.input.isolation);
    writeJson(resolve(root, files.exactScreen), fixture.input.exactScreen);
    writeJson(resolve(root, files.semanticOracle), { pass: false });
    const artifactDigests = Object.fromEntries(
      Object.entries(files)
        .filter(([name]) => name !== "semanticOracle")
        .map(([name, file]) => [name, digest(resolve(root, file))]),
    );
    writeJson(resolve(root, "rccp.probe.json"), {
      ok: false,
      mode: fixture.input.spec.mode,
      error: null,
      provider: fixture.input.provider,
      binary: fixture.input.binary,
      artifacts: files,
      artifactDigests,
    });

    const rescorer = resolve(here, "rccp-rescore-live-conversation.mjs");
    const first = spawnSync(process.execPath, [rescorer, root], { encoding: "utf8" });
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.equal(JSON.parse(readFileSync(resolve(root, "rccp.probe.json"), "utf8")).ok, true);

    writeFileSync(resolve(root, files.raw), `${fixture.input.raw}\n`);
    const second = spawnSync(process.execPath, [rescorer, root], { encoding: "utf8" });
    assert.equal(second.status, 1, `${second.stdout}\n${second.stderr}`);
    const tampered = JSON.parse(readFileSync(resolve(root, "rccp.probe.json"), "utf8"));
    assert.equal(tampered.oracleChecks.artifact_digests_valid, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function artifactFixture(label) {
  const suffix = createHash("sha256").update(label).digest("hex").slice(0, 12);
  const sessionId = `session-${suffix}`;
  const projectId = `project-${suffix}`;
  const taskId = `bg-${Number.parseInt(suffix.slice(0, 2), 16) + 1}`;
  const task = `read-only receipt comparison ${suffix}`;
  const startedAt = new Date(1_700_000_000_000 + Number.parseInt(suffix.slice(0, 8), 16)).toISOString();
  const completedAt = new Date(Date.parse(startedAt) + 5_000).toISOString();
  const toolNames = ["framework_status", "inspect_background_tasks", "memory_status", "organism_status", "tooling_status"];
  const statusProtocols = [
    RCCP_RECEIPT_PROTOCOLS.tooling,
    RCCP_RECEIPT_PROTOCOLS.organism,
    RCCP_RECEIPT_PROTOCOLS.framework,
    RCCP_RECEIPT_PROTOCOLS.memory,
  ];
  const steps = {
    backgroundStart: "background_start",
    backgroundRunningCheck: "background_running_check",
    backgroundStatus: "background_status",
    capability: "capability",
    continuitySeed: "continuity_seed",
    continuityFollowupOne: "continuity_followup_one",
    continuityFollowupTwo: "continuity_followup_two",
    backgroundFinalCheck: "background_final_check",
  };
  const prompts = Object.fromEntries([
    steps.backgroundStatus,
    steps.capability,
    steps.continuitySeed,
    steps.continuityFollowupOne,
    steps.continuityFollowupTwo,
  ].map((step) => [step, `prompt ${step} ${suffix}`]));
  const runningTask = { id: taskId, agent: "researcher", task, status: "running", startedAt, carriedTurns: 0 };
  const doneTask = { ...runningTask, status: "done", completedAt, result: `receipt synthesis ${suffix}` };
  const artifact = {
    id: `artifact-${suffix}`,
    taskId,
    agent: "researcher",
    scope: "read-only",
    task,
    result: doneTask.result,
    createdAt: completedAt,
    carriedTurns: 0,
    provenance: {
      protocol: RCCP_RECEIPT_PROTOCOLS.backgroundArtifact,
      source: "background-lane",
      session: { id: sessionId, projectId, durableRunRecordId: `record-${suffix}` },
      producer: { parentAgentId: "omega-chat", agentId: "chat-sub-researcher", model: `model-${suffix}`, providerId: "openai" },
      run: { id: `run-${suffix}`, traceId: `trace-${suffix}` },
      execution: { mode: "artifact-only", resumed: false },
    },
    artifactOnly: true,
  };
  const initialTask = { ...runningTask, target: runningTask.agent };
  delete initialTask.agent;
  const finalTask = { ...doneTask, target: doneTask.agent, artifactId: artifact.id };
  delete finalTask.agent;

  const capabilityAnswer = JSON.stringify({
    callableTools: toolNames,
    observedReceiptProtocols: statusProtocols,
    posture: { toolForge: false, recursiveSelfImprovement: false },
  });
  const continuityIdentity = JSON.stringify({ conversationId: sessionId, workspaceId: projectId });
  const continuityDerived = JSON.stringify({
    same: sessionId === projectId,
    conversationIdLength: sessionId.length,
    workspaceIdLength: projectId.length,
  });
  const answers = [
    JSON.stringify({ taskId, status: "running" }),
    capabilityAnswer,
    JSON.stringify({ sessionId, projectId }),
    continuityIdentity,
    continuityDerived,
  ];
  const transcript = promptsInOrder(prompts, steps).flatMap((prompt, index) => [
    { role: "user", content: prompt },
    { role: "assistant", content: answers[index] },
  ]);
  const initialSessionRecord = {
    id: `record-${suffix}`,
    createdAt: startedAt,
    metadata: { chatSessionId: sessionId, projectId, transcript: [], backgroundTasks: [initialTask], backgroundArtifacts: [] },
  };
  const finalSessionRecord = {
    ...initialSessionRecord,
    metadata: { chatSessionId: sessionId, projectId, transcript, backgroundTasks: [finalTask], backgroundArtifacts: [artifact] },
  };

  const segments = [
    [steps.backgroundStart, "slash_command", `/background ${suffix}`, `${JSON.stringify({ background: { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.background, id: taskId, agent: "researcher", task, status: "running" } })}\nstatus=ready\n`],
    [steps.backgroundRunningCheck, "slash_command", "/tasks --json", `${JSON.stringify({ tasks: [runningTask], counts: { total: 1, running: 1, done: 0 } })}\nstatus=ready\n`],
    [steps.backgroundStatus, "model_prompt", prompts[steps.backgroundStatus], turnFrame(prompts[steps.backgroundStatus], [
      toolCard("Inspect Background Tasks", { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.backgroundInspection, mode: "list", readOnly: true, tasks: [runningTask], counts: { total: 1, running: 1 } }),
    ], answers[0])],
    [steps.capability, "model_prompt", prompts[steps.capability], turnFrame(prompts[steps.capability], [
      toolCard("Tooling Status", { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.tooling, tools: { names: toolNames } }),
      toolCard("Organism Status", { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.organism }),
      toolCard("Framework Status", { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.framework, runtimeOrgans: { toolForge: { enabled: false }, recursiveSelfImprovement: { enabled: false } } }),
      toolCard("Memory Status", { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.memory, sessionId, projectId }),
    ], answers[1])],
    [steps.continuitySeed, "model_prompt", prompts[steps.continuitySeed], turnFrame(prompts[steps.continuitySeed], [
      toolCard("Memory Status", { ok: true, protocol: RCCP_RECEIPT_PROTOCOLS.memory, sessionId, projectId }),
    ], answers[2])],
    [steps.continuityFollowupOne, "model_prompt", prompts[steps.continuityFollowupOne], turnFrame(prompts[steps.continuityFollowupOne], [], answers[3])],
    [steps.continuityFollowupTwo, "model_prompt", prompts[steps.continuityFollowupTwo], turnFrame(prompts[steps.continuityFollowupTwo], [], answers[4])],
    [steps.backgroundFinalCheck, "slash_command", "/tasks --json", `${JSON.stringify({ tasks: [doneTask], counts: { total: 1, running: 0, done: 1 } })}\nstatus=ready\n`],
  ];
  const built = buildRawAndActions(segments);
  const spec = {
    version: 1,
    mode: "live-real-conversational-capability",
    sessionId,
    projectId,
    perTurnTimeoutMs: 30_000,
    allowedTools: toolNames,
    automaticMemoryRecall: false,
    steps,
  };
  const isolation = {
    kind: "omega-tui-sim-hard-isolation/v1",
    commandIsolation: "docker",
    network: "none",
    inheritedHostEnvironment: false,
    extraReadRoots: false,
    mcpServers: false,
    solo: true,
    sessionId,
    projectId,
    toolNames,
  };
  return {
    suffix,
    toolNames,
    statusProtocols,
    input: {
      raw: built.raw,
      actionLogText: built.actionLogText,
      spec,
      provider: { scripted: false, backend: "codex", model: `model-${suffix}`, auth: { verified: true, vendor: "openai", mode: "oauth", valuesPrinted: false } },
      isolation,
      initialSessionRecord,
      finalSessionRecord,
      exactScreen: {
        protocol: "omega-pty-xterm-screen/v1",
        ok: true,
        activeBuffer: "normal",
        health: {
          normalBufferRestored: true,
          cursorInBounds: true,
          exactCaptureFinalized: true,
        },
      },
      artifactIntegrity: { raw: true, actions: true, spec: true, initialSession: true, finalSession: true, isolation: true, exactScreen: true },
      binary: {
        source: "OMEGA_BIN",
        value: `/bin/omega-${suffix}`,
        bytes: suffix.length,
        sha256: createHash("sha256").update(`omega-${suffix}`).digest("hex"),
      },
    },
  };
}

function promptsInOrder(prompts, steps) {
  return [steps.backgroundStatus, steps.capability, steps.continuitySeed, steps.continuityFollowupOne, steps.continuityFollowupTwo]
    .map((step) => prompts[step]);
}

function toolCard(title, payload) {
  const body = JSON.stringify(payload, null, 2).split("\n").map((line) => `\u2502 ${line}`).join("\n");
  return `\u2502 \u2713 ${title}\n${body}\n\u2570`;
}

function turnFrame(prompt, cards, answer) {
  return [`\u258c you`, `  ${prompt}`, "", `\u258c omega`, "", ...cards, "", `\u258c omega`, `  ${answer}`, "status=ready", ""].join("\n");
}

function buildRawAndActions(segments) {
  let raw = "";
  let sequence = 0;
  let previousHash = "";
  const records = [];
  const append = (event) => {
    const record = buildActionLogEvent(event, ++sequence, previousHash);
    records.push(record);
    previousHash = record.eventHash;
  };
  for (const [step, actionKind, text, segment] of segments) {
    const actionId = `${step}-action`;
    append({ type: "pty_input", actionId, step, phase: "type", text, dataBase64: Buffer.from(text).toString("base64") });
    const startOffset = raw.length;
    raw += segment;
    append({
      type: "action_result",
      actionKind,
      actionId,
      step,
      startOffset,
      endOffset: raw.length,
      durationMs: 100,
      typed: true,
      submitEchoed: true,
      settled: true,
    });
  }
  return { raw, actionLogText: `${records.map((record) => JSON.stringify(record)).join("\n")}\n` };
}

function failedChecks(oracle) {
  return JSON.stringify(oracle.checks.filter((entry) => !entry.pass), null, 2);
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}
