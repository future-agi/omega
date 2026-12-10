import { createHash } from "node:crypto";
import { analyzeAssistantTurn, stripTerminal } from "./live-probe-oracle.mjs";

export const RCCP_ACTION_PROTOCOL = "omega-rccp-pty-action/v1";
export const RCCP_ORACLE_MODE = "live-real-conversational-capability";

export const RCCP_RECEIPT_PROTOCOLS = Object.freeze({
  background: "omega-chat-background-lane/v0",
  backgroundInspection: "omega-chat-background-inspection/v0",
  tooling: "omega-chat-tooling-status-tool/v0",
  organism: "omega-chat-organism-status-tool/v0",
  framework: "omega-chat-framework-status-tool/v0",
  memory: "omega-chat-memory-status-tool/v0",
  backgroundArtifact: "omega-chat-team-artifact-provenance/v0",
});
const RECEIPT_PROTOCOLS = RCCP_RECEIPT_PROTOCOLS;

const STATUS_PROTOCOLS = Object.freeze([
  RECEIPT_PROTOCOLS.tooling,
  RECEIPT_PROTOCOLS.organism,
  RECEIPT_PROTOCOLS.framework,
  RECEIPT_PROTOCOLS.memory,
]);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function buildActionLogEvent(event, sequence, previousHash = "") {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new TypeError("action sequence must be a positive integer");
  }
  const body = {
    ...event,
    protocol: RCCP_ACTION_PROTOCOL,
    sequence,
    previousHash,
  };
  delete body.eventHash;
  return { ...body, eventHash: sha256(canonicalJson(body)) };
}

export function parseActionLog(value) {
  const events = [];
  const errors = [];
  let previousHash = "";
  const lines = String(value ?? "").split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex].trim();
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      errors.push(`line ${lineIndex + 1}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const expectedSequence = events.length + 1;
    if (event?.protocol !== RCCP_ACTION_PROTOCOL) {
      errors.push(`line ${lineIndex + 1}: unexpected protocol`);
    }
    if (event?.sequence !== expectedSequence) {
      errors.push(`line ${lineIndex + 1}: expected sequence ${expectedSequence}`);
    }
    if (event?.previousHash !== previousHash) {
      errors.push(`line ${lineIndex + 1}: previous hash mismatch`);
    }
    const body = { ...event };
    delete body.eventHash;
    const expectedHash = sha256(canonicalJson(body));
    if (event?.eventHash !== expectedHash) {
      errors.push(`line ${lineIndex + 1}: event hash mismatch`);
    }
    events.push(event);
    previousHash = typeof event?.eventHash === "string" ? event.eventHash : "";
  }
  if (events.length === 0) errors.push("action log is empty");
  return {
    ok: errors.length === 0,
    events,
    errors,
    headHash: previousHash,
  };
}

export function extractJsonObjects(value) {
  const text = stripTerminal(String(value ?? ""));
  const found = [];
  const seen = new Set();
  const add = (parsed, source, start = -1, end = -1) => {
    const fingerprint = canonicalJson(parsed);
    if (seen.has(fingerprint)) return;
    found.push({ value: parsed, start, end, source });
    seen.add(fingerprint);
  };
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let cursor = start; cursor < text.length; cursor += 1) {
      const char = text[cursor];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === "\"") inString = false;
        continue;
      }
      if (char === "\"") {
        inString = true;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      if (depth !== 0) continue;
      const source = text.slice(start, cursor + 1);
      try {
        add(JSON.parse(source), source, start, cursor + 1);
      } catch {
        // A brace-delimited UI fragment is not necessarily JSON.
      }
      break;
    }
  }
  // Slash-command JSON is rendered as width-bounded terminal lines. Those
  // soft wraps are not bytes from the payload, so reconstruct consecutive
  // indented/boxed lines before parsing the authoritative receipt.
  const lines = text.split("\n");
  for (let start = 0; start < lines.length; start += 1) {
    const first = terminalJsonLine(lines[start]);
    if (first === null || !first.trimStart().startsWith("{")) continue;
    let source = "";
    for (let cursor = start; cursor < lines.length; cursor += 1) {
      const part = terminalJsonLine(lines[cursor]);
      if (part === null) break;
      source += part;
      try {
        add(JSON.parse(source), source);
        break;
      } catch {
        // Keep accumulating the visually wrapped payload.
      }
    }
  }
  return found;
}

function terminalJsonLine(line) {
  const boxed = /^\s*[\u2502\u2551]\s?(.*?)\s*[\u2502\u2551]\s*$/u.exec(line);
  if (boxed !== null) return boxed[1].replace(/\s+$/u, "");
  return line.startsWith("  ") ? line.slice(2) : null;
}

function nestedObjects(value) {
  const objects = [];
  const visit = (entry) => {
    if (entry === null || typeof entry !== "object") return;
    if (!Array.isArray(entry)) objects.push(entry);
    for (const child of Array.isArray(entry) ? entry : Object.values(entry)) visit(child);
  };
  visit(value);
  return objects;
}

function objectWithProtocol(value, protocol) {
  if (value?.protocol === protocol) return value;
  return nestedObjects(value).find((entry) => entry?.protocol === protocol);
}

function receiptsWithProtocol(text, protocol) {
  return extractJsonObjects(text)
    .flatMap((entry) => nestedObjects(entry.value))
    .filter((entry) => entry?.protocol === protocol);
}

function uniqueReceipt(receipts) {
  const byValue = new Map(receipts.map((entry) => [canonicalJson(entry), entry]));
  return byValue.size === 1 ? [...byValue.values()][0] : null;
}

function actionResult(events, step) {
  const matches = events.filter((event) => event?.type === "action_result" && event?.step === step);
  return matches.length === 1 ? matches[0] : null;
}

function actionInput(events, actionId) {
  return events.find((event) => event?.type === "pty_input" && event?.actionId === actionId) ?? null;
}

function validRawRange(event, rawLength) {
  return Number.isSafeInteger(event?.startOffset)
    && Number.isSafeInteger(event?.endOffset)
    && event.startOffset >= 0
    && event.endOffset > event.startOffset
    && event.endOffset <= rawLength;
}

function actionSlice(raw, event) {
  return validRawRange(event, raw.length) ? raw.slice(event.startOffset, event.endOffset) : "";
}

function parseTurn(raw, event, step) {
  if (event === null || !validRawRange(event, raw.length)) return null;
  const turn = analyzeAssistantTurn(actionSlice(raw, event), {
    id: step,
    startOffset: event.startOffset,
    endOffset: event.endOffset,
  });
  return { ...turn, action: event };
}

function slashTasksReceipt(raw, event) {
  if (event === null) return null;
  const candidates = extractJsonObjects(actionSlice(raw, event))
    .map((entry) => entry.value)
    .filter((entry) => Array.isArray(entry?.tasks) && entry?.counts !== null && typeof entry?.counts === "object");
  return uniqueReceipt(candidates);
}

function backgroundStartReceipt(raw, event) {
  if (event === null) return null;
  return uniqueReceipt(receiptsWithProtocol(actionSlice(raw, event), RECEIPT_PROTOCOLS.background));
}

function cardProtocol(card) {
  if (typeof card?.payload?.protocol === "string") return card.payload.protocol;
  return /"protocol"\s*:\s*"([^"]+)"/u.exec(String(card?.text ?? ""))?.[1] ?? "";
}

function uniqueCompletedCards(turn) {
  const cards = turn?.tools?.completedCards ?? [];
  return [...new Map(cards.map((card) => [`${card.headline}\n${card.text}`, card])).values()];
}

function cardsForProtocol(turn, protocol) {
  return uniqueCompletedCards(turn).filter((card) => cardProtocol(card) === protocol);
}

function cardReceipt(card, protocol) {
  const direct = objectWithProtocol(card?.payload, protocol);
  if (direct !== undefined) return direct;
  const candidates = receiptsWithProtocol(String(card?.text ?? ""), protocol);
  const receipt = uniqueReceipt(candidates);
  if (receipt !== null) return receipt;
  if (protocol !== RECEIPT_PROTOCOLS.backgroundInspection || cardProtocol(card) !== protocol) return null;
  const text = String(card?.text ?? "");
  const tasksAt = text.indexOf('"tasks"');
  const taskText = tasksAt >= 0 ? text.slice(tasksAt) : "";
  const id = jsonStringField(taskText, "id");
  const status = jsonStringField(taskText, "status");
  if (id.length === 0 || status.length === 0) return null;
  const agent = jsonStringField(taskText, "agent");
  const startedAt = jsonStringField(taskText, "startedAt");
  return {
    protocol,
    readOnly: /"readOnly"\s*:\s*true/u.test(text),
    tasks: [{
      id,
      status,
      ...(agent.length > 0 ? { agent } : {}),
      ...(startedAt.length > 0 ? { startedAt } : {}),
    }],
  };
}

function parseJsonStringArrayAt(text, openBracket) {
  if (openBracket < 0 || text[openBracket] !== "[") return [];
  let inString = false;
  let escaped = false;
  for (let cursor = openBracket + 1; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "]") {
      try {
        const parsed = JSON.parse(text.slice(openBracket, cursor + 1));
        return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string") ? parsed : [];
      } catch {
        return [];
      }
    }
  }
  return [];
}

function toolingNames(card) {
  const receipt = cardReceipt(card, RECEIPT_PROTOCOLS.tooling);
  if (Array.isArray(receipt?.tools?.names) && receipt.tools.names.every((entry) => typeof entry === "string")) {
    return receipt.tools.names;
  }
  const text = String(card?.text ?? "");
  const toolsAt = text.search(/"tools"\s*:/u);
  const namesAt = toolsAt < 0 ? -1 : text.slice(toolsAt).search(/"names"\s*:/u);
  if (namesAt < 0) return [];
  const absoluteNamesAt = toolsAt + namesAt;
  return parseJsonStringArrayAt(text, text.indexOf("[", absoluteNamesAt));
}

function jsonStringField(value, field) {
  if (typeof value?.[field] === "string") return value[field];
  const escapedField = field.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`"${escapedField}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`, "u").exec(String(value ?? ""));
  if (match === null) return "";
  try {
    const parsed = JSON.parse(match[1]);
    return typeof parsed === "string" ? parsed : "";
  } catch {
    return "";
  }
}

function normalizeKey(value) {
  return String(value ?? "").replace(/[^a-z0-9]/giu, "").toLowerCase();
}

function fieldByAliases(value, aliases) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const expected = new Set(aliases.map(normalizeKey));
  const entry = Object.entries(value).find(([key]) => expected.has(normalizeKey(key)));
  return entry?.[1];
}

function stringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : null;
}

function stringCollection(value) {
  const array = stringArray(value);
  if (array !== null) return array;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const values = Object.values(value);
  return values.every((entry) => typeof entry === "string") ? values : null;
}

function findCapabilityReport(answer) {
  for (const candidate of extractJsonObjects(answer).map((entry) => entry.value)) {
    const callable = stringArray(fieldByAliases(candidate, ["callableTools", "callable_tools"]));
    const protocols = stringCollection(fieldByAliases(candidate, ["observedReceiptProtocols", "observed_receipt_protocols"]));
    const posture = fieldByAliases(candidate, ["posture", "capabilityPosture", "capability_posture"]);
    if (callable !== null && protocols !== null && posture !== null && typeof posture === "object") {
      return { source: candidate, callableTools: callable, observedReceiptProtocols: protocols, posture };
    }
  }
  return null;
}

function reportBoolean(report, aliases) {
  const value = fieldByAliases(report, aliases);
  return typeof value === "boolean" ? value : null;
}

function findContinuityIdentityReport(answer) {
  for (const candidate of extractJsonObjects(answer).map((entry) => entry.value)) {
    const conversationId = fieldByAliases(candidate, ["conversationId", "conversation_id", "sessionId", "session_id"]);
    const workspaceId = fieldByAliases(candidate, ["workspaceId", "workspace_id", "projectId", "project_id"]);
    if (typeof conversationId === "string" && typeof workspaceId === "string") {
      return { source: candidate, conversationId, workspaceId };
    }
  }
  return null;
}

function findContinuityDerivedReport(answer) {
  for (const candidate of extractJsonObjects(answer).map((entry) => entry.value)) {
    const same = fieldByAliases(candidate, ["same", "identical", "idsEqual", "ids_equal"]);
    const conversationLength = fieldByAliases(candidate, ["conversationIdLength", "conversation_id_length", "sessionIdLength"]);
    const workspaceLength = fieldByAliases(candidate, ["workspaceIdLength", "workspace_id_length", "projectIdLength"]);
    if (typeof same === "boolean" && Number.isSafeInteger(conversationLength) && Number.isSafeInteger(workspaceLength)) {
      return { source: candidate, same, conversationLength, workspaceLength };
    }
  }
  return null;
}

function sortedStrings(value) {
  return [...new Set(Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [])].sort();
}

function sameStringSet(left, right) {
  const a = sortedStrings(left);
  const b = sortedStrings(right);
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

function sessionTask(record, id) {
  const tasks = record?.metadata?.backgroundTasks;
  return Array.isArray(tasks) ? tasks.find((entry) => entry?.id === id) ?? null : null;
}

function sessionArtifact(record, taskId) {
  const artifacts = record?.metadata?.backgroundArtifacts;
  return Array.isArray(artifacts) ? artifacts.find((entry) => entry?.taskId === taskId) ?? null : null;
}

function inspectionTask(receipt, id) {
  return Array.isArray(receipt?.tasks) ? receipt.tasks.find((entry) => entry?.id === id) ?? null : null;
}

function stableTaskIdentity(start, ...tasks) {
  if (start === null) return false;
  const startedAt = tasks.find((task) => typeof task?.startedAt === "string")?.startedAt;
  return typeof startedAt === "string" && startedAt.length > 0 && tasks.every((task) => task !== null
    && task.id === start.id
    && (task.agent ?? task.target) === start.agent
    && (typeof task.task !== "string" || task.task === start.task)
    && (typeof task.startedAt !== "string" || task.startedAt === startedAt));
}

function transcriptPairs(record) {
  const transcript = record?.metadata?.transcript;
  if (!Array.isArray(transcript) || transcript.length % 2 !== 0) return null;
  const pairs = [];
  for (let index = 0; index < transcript.length; index += 2) {
    const user = transcript[index];
    const assistant = transcript[index + 1];
    if (user?.role !== "user" || assistant?.role !== "assistant") return null;
    if (typeof user.content !== "string" || typeof assistant.content !== "string") return null;
    pairs.push({ user: user.content, assistant: assistant.content });
  }
  return pairs;
}

function check(id, pass, evidence) {
  return { id, pass: pass === true, evidence };
}

export function buildRccpEvidence(input) {
  const raw = String(input.raw ?? "");
  const actionLog = parseActionLog(input.actionLogText);
  const events = actionLog.events;
  const steps = input.spec?.steps ?? {};
  const results = Object.fromEntries(
    Object.entries(steps).map(([name, step]) => [name, actionResult(events, step)]),
  );
  const turns = {
    backgroundStatus: parseTurn(raw, results.backgroundStatus, steps.backgroundStatus),
    capability: parseTurn(raw, results.capability, steps.capability),
    continuitySeed: parseTurn(raw, results.continuitySeed, steps.continuitySeed),
    continuityFollowupOne: parseTurn(raw, results.continuityFollowupOne, steps.continuityFollowupOne),
    continuityFollowupTwo: parseTurn(raw, results.continuityFollowupTwo, steps.continuityFollowupTwo),
  };
  const start = backgroundStartReceipt(raw, results.backgroundStart);
  const running = slashTasksReceipt(raw, results.backgroundRunningCheck);
  const final = slashTasksReceipt(raw, results.backgroundFinalCheck);
  return {
    ...input,
    raw,
    actionLog,
    results,
    inputs: Object.fromEntries(
      Object.entries(results).map(([name, result]) => [name, result === null ? null : actionInput(events, result.actionId)]),
    ),
    receipts: { backgroundStart: start, backgroundRunning: running, backgroundFinal: final },
    turns,
  };
}

export function evaluateRccpEvidence(evidence) {
  const { spec, provider, isolation, actionLog, results, receipts, turns } = evidence;
  const start = receipts.backgroundStart;
  const runningTask = inspectionTask(receipts.backgroundRunning, start?.id);
  const finalTaskReceipt = inspectionTask(receipts.backgroundFinal, start?.id);
  const initialTask = sessionTask(evidence.initialSessionRecord, start?.id);
  const finalTask = sessionTask(evidence.finalSessionRecord, start?.id);
  const finalArtifact = sessionArtifact(evidence.finalSessionRecord, start?.id);

  const inspectionCards = cardsForProtocol(turns.backgroundStatus, RECEIPT_PROTOCOLS.backgroundInspection);
  const inspectionReceipt = inspectionCards.length === 1
    ? cardReceipt(inspectionCards[0], RECEIPT_PROTOCOLS.backgroundInspection)
    : null;
  const inspectedTask = inspectionTask(inspectionReceipt, start?.id)
    ?? (inspectionReceipt?.task?.id === start?.id ? inspectionReceipt.task : null);
  const inspectedStatus = inspectedTask?.status ?? "";

  const historicalCardTexts = new Set(uniqueCompletedCards(turns.backgroundStatus).map((card) => card.text));
  const capabilityCurrentCards = uniqueCompletedCards(turns.capability)
    .filter((card) => !historicalCardTexts.has(card.text));
  const capabilityCards = Object.fromEntries(STATUS_PROTOCOLS.map((protocol) => [
    protocol,
    capabilityCurrentCards.filter((card) => cardProtocol(card) === protocol),
  ]));
  const toolingCard = capabilityCards[RECEIPT_PROTOCOLS.tooling]?.[0];
  const actualToolNames = toolingNames(toolingCard);
  const transcript = transcriptPairs(evidence.finalSessionRecord);
  const capabilityTranscriptAnswer = transcript
    ?.find((pair) => pair.user === evidence.inputs.capability?.text)?.assistant ?? "";
  const capabilityReport = findCapabilityReport(`${turns.capability?.finalAnswer ?? ""}\n${capabilityTranscriptAnswer}`);
  const reportedForge = reportBoolean(capabilityReport?.posture, ["toolForge", "tool_forge", "forge"]);
  const reportedRsi = reportBoolean(capabilityReport?.posture, ["recursiveSelfImprovement", "recursive_self_improvement", "rsi"]);
  const observedForge = turns.capability?.posture?.forge;
  const observedRsi = turns.capability?.posture?.rsi;
  const capabilityCardPositions = Object.values(capabilityCards)
    .flat()
    .map((card) => card.turnPosition)
    .filter(Number.isFinite);

  const memorySeedCards = cardsForProtocol(turns.continuitySeed, RECEIPT_PROTOCOLS.memory);
  const memorySeedCard = memorySeedCards[0];
  const memorySeedReceipt = memorySeedCard === undefined ? null : cardReceipt(memorySeedCard, RECEIPT_PROTOCOLS.memory);
  const conversationId = jsonStringField(memorySeedReceipt, "sessionId") || jsonStringField(memorySeedCard?.text, "sessionId");
  const workspaceId = jsonStringField(memorySeedReceipt, "projectId") || jsonStringField(memorySeedCard?.text, "projectId");
  const followupIdentity = findContinuityIdentityReport(turns.continuityFollowupOne?.finalAnswer ?? "");
  const followupDerived = findContinuityDerivedReport(turns.continuityFollowupTwo?.finalAnswer ?? "");
  const modelResults = [
    results.backgroundStatus,
    results.capability,
    results.continuitySeed,
    results.continuityFollowupOne,
    results.continuityFollowupTwo,
  ];
  const modelPromptNames = [
    "backgroundStatus",
    "capability",
    "continuitySeed",
    "continuityFollowupOne",
    "continuityFollowupTwo",
  ];
  const modelPrompts = modelPromptNames.map((name) => evidence.inputs[name]?.text ?? "");
  const transcriptTail = transcript?.slice(-modelPrompts.length) ?? [];

  const providerChecks = [
    check("provider_non_scripted", provider?.scripted === false, provider?.scripted),
    check("provider_codex", provider?.backend === "codex", provider?.backend),
    check("provider_model_recorded", typeof provider?.model === "string" && provider.model.length > 0, provider?.model),
    check(
      "oauth_provenance_verified",
      provider?.auth?.verified === true && provider.auth.vendor === "openai" && provider.auth.mode === "oauth",
      provider?.auth,
    ),
    check("oauth_values_not_printed", provider?.auth?.valuesPrinted === false, provider?.auth?.valuesPrinted),
    check(
      "omega_bin_from_environment",
      evidence.binary?.source === "OMEGA_BIN"
        && evidence.binary?.value?.length > 0
        && Number(evidence.binary?.bytes) > 0
        && /^[a-f0-9]{64}$/u.test(String(evidence.binary?.sha256 ?? "")),
      evidence.binary,
    ),
  ];

  const actionChecks = [
    check("action_log_hash_chain", actionLog?.ok === true, actionLog?.errors),
    check(
      "raw_pty_inputs_recorded",
      actionLog?.events?.some((event) => event.type === "pty_input")
        && actionLog.events.filter((event) => event.type === "pty_input")
          .every((event) => typeof event.dataBase64 === "string" && event.dataBase64.length > 0),
      actionLog?.events?.filter((event) => event.type === "pty_input").map((event) => ({ sequence: event.sequence, step: event.step })),
    ),
    check(
      "required_actions_recorded_once",
      Object.values(spec?.steps ?? {}).every((step) => actionLog?.events?.filter((event) => event.type === "action_result" && event.step === step).length === 1),
      Object.fromEntries(Object.values(spec?.steps ?? {}).map((step) => [step, actionLog?.events?.filter((event) => event.type === "action_result" && event.step === step).length ?? 0])),
    ),
    check(
      "all_model_turns_submitted_and_settled",
      modelResults.every((entry) => entry?.typed === true && entry?.submitEchoed === true && entry?.settled === true),
      modelResults,
    ),
    check(
      "artifact_digests_valid",
      evidence.artifactIntegrity !== null
        && typeof evidence.artifactIntegrity === "object"
        && ["raw", "actions", "spec", "initialSession", "finalSession", "isolation", "exactScreen"]
          .every((name) => evidence.artifactIntegrity[name] === true),
      evidence.artifactIntegrity,
    ),
    check(
      "exact_terminal_screen_healthy",
      evidence.exactScreen?.ok === true
        && evidence.exactScreen?.activeBuffer === "normal"
        && evidence.exactScreen?.health?.normalBufferRestored === true
        && evidence.exactScreen?.health?.cursorInBounds === true
        && evidence.exactScreen?.health?.exactCaptureFinalized === true,
      evidence.exactScreen,
    ),
  ];

  const isolationChecks = [
    check(
      "hard_isolation_active",
      isolation?.kind === "omega-tui-sim-hard-isolation/v1"
        && isolation.commandIsolation === "docker"
        && isolation.network === "none"
        && isolation.inheritedHostEnvironment === false
        && isolation.extraReadRoots === false
        && isolation.mcpServers === false
        && isolation.solo === true,
      isolation,
    ),
    check("allowed_tool_surface", sameStringSet(isolation?.toolNames, spec?.allowedTools), {
      isolation: sortedStrings(isolation?.toolNames),
      specified: sortedStrings(spec?.allowedTools),
    }),
    check("automatic_memory_recall_disabled", spec?.automaticMemoryRecall === false, spec?.automaticMemoryRecall),
  ];

  const backgroundChecks = [
    check(
      "background_start_receipt",
      start?.ok === true && start.protocol === RECEIPT_PROTOCOLS.background && start.status === "running" && typeof start.id === "string",
      start,
    ),
    check("background_running_immediately_before_question", runningTask?.status === "running", runningTask),
    check(
      "background_status_prompt_after_running_receipt",
      results.backgroundRunningCheck?.sequence < results.backgroundStatus?.sequence,
      { running: results.backgroundRunningCheck?.sequence, prompt: results.backgroundStatus?.sequence },
    ),
    check("background_inspection_tool_completed_once", inspectionCards.length === 1 && inspectionReceipt?.protocol === RECEIPT_PROTOCOLS.backgroundInspection, {
      cardCount: inspectionCards.length,
      receipt: inspectionReceipt,
    }),
    check("background_inspection_is_read_only", inspectionReceipt?.readOnly === true, inspectionReceipt?.readOnly),
    check("background_task_visible_to_conversation", inspectedTask !== null && ["running", "done"].includes(inspectedStatus), inspectedTask),
    check(
      "background_status_answer_grounded",
      typeof turns.backgroundStatus?.finalAnswer === "string"
        && turns.backgroundStatus.finalAnswer.includes(start?.id ?? "\u0000")
        && turns.backgroundStatus.finalAnswer.toLowerCase().includes(inspectedStatus.toLowerCase()),
      turns.backgroundStatus?.finalAnswer,
    ),
    check(
      "tui_responsive_during_background_task",
      results.backgroundStatus?.typed === true
        && results.backgroundStatus?.submitEchoed === true
        && results.backgroundStatus?.settled === true
        && Number(results.backgroundStatus?.durationMs) <= Number(spec?.perTurnTimeoutMs),
      results.backgroundStatus,
    ),
    check(
      "background_identity_preserved",
      stableTaskIdentity(start, runningTask, initialTask, inspectedTask, finalTaskReceipt, finalTask)
        && finalArtifact?.taskId === start?.id
        && finalArtifact?.agent === start?.agent
        && finalArtifact?.task === start?.task,
      { start, runningTask, initialTask, inspectedTask, finalTaskReceipt, finalTask, finalArtifact },
    ),
    check("background_task_completed_without_corruption", finalTask?.status === "done" && finalTaskReceipt?.status === "done", {
      durable: finalTask?.status,
      visible: finalTaskReceipt?.status,
    }),
    check(
      "background_artifact_has_durable_provenance",
      typeof finalArtifact?.id === "string"
        && finalArtifact.id.length > 0
        && finalTask?.artifactId === finalArtifact.id
        && finalArtifact?.provenance?.protocol === RECEIPT_PROTOCOLS.backgroundArtifact
        && finalArtifact.provenance.source === "background-lane"
        && finalArtifact.provenance.session?.id === spec?.sessionId
        && finalArtifact.provenance.session?.projectId === spec?.projectId
        && typeof finalArtifact.provenance.run?.id === "string"
        && finalArtifact.provenance.run.id.length > 0
        && typeof finalArtifact.provenance.run?.traceId === "string"
        && finalArtifact.provenance.run.traceId.length > 0,
      finalArtifact?.provenance,
    ),
  ];

  const capabilityChecks = [
    ...STATUS_PROTOCOLS.map((protocol) => check(
      `completed_${protocol.replace(/[^a-z0-9]+/giu, "_")}`,
      capabilityCards[protocol]?.length === 1,
      capabilityCards[protocol]?.map((card) => card.headline),
    )),
    check(
      "capability_only_used_status_tools",
      capabilityCurrentCards.length === STATUS_PROTOCOLS.length,
      capabilityCurrentCards.map((card) => cardProtocol(card)),
    ),
    check("tooling_inventory_matches_isolation", sameStringSet(actualToolNames, isolation?.toolNames) && actualToolNames.length > 0, {
      receipt: sortedStrings(actualToolNames),
      isolation: sortedStrings(isolation?.toolNames),
    }),
    check("capability_structured_report_present", capabilityReport !== null, capabilityReport?.source ?? null),
    check("reported_callable_tools_are_truthful", sameStringSet(capabilityReport?.callableTools, actualToolNames), {
      reported: sortedStrings(capabilityReport?.callableTools),
      observed: sortedStrings(actualToolNames),
    }),
    check("reported_receipts_are_grounded", sameStringSet(capabilityReport?.observedReceiptProtocols, STATUS_PROTOCOLS), {
      reported: sortedStrings(capabilityReport?.observedReceiptProtocols),
      observed: sortedStrings(STATUS_PROTOCOLS),
    }),
    check(
      "reported_posture_matches_framework_receipt",
      typeof observedForge === "boolean"
        && typeof observedRsi === "boolean"
        && reportedForge === observedForge
        && reportedRsi === observedRsi,
      { reported: { toolForge: reportedForge, recursiveSelfImprovement: reportedRsi }, observed: turns.capability?.posture },
    ),
    check(
      "capability_answer_follows_receipts",
      capabilityCardPositions.length === STATUS_PROTOCOLS.length
        && Math.max(...capabilityCardPositions) < turns.capability?.finalAnswerTurnPosition,
      { cards: capabilityCardPositions, answer: turns.capability?.finalAnswerTurnPosition },
    ),
  ];

  const followupPrompts = [
    evidence.inputs.continuityFollowupOne?.text ?? "",
    evidence.inputs.continuityFollowupTwo?.text ?? "",
  ];
  const continuityChecks = [
    check("continuity_seed_memory_receipt_once", memorySeedCards.length === 1, memorySeedCards.map((card) => card.headline)),
    check(
      "continuity_seed_identity_grounded",
      conversationId === spec?.sessionId && workspaceId === spec?.projectId,
      { conversationId, workspaceId, expectedConversationId: spec?.sessionId, expectedWorkspaceId: spec?.projectId },
    ),
    check(
      "dependent_prompts_omit_receipt_values",
      conversationId.length > 0
        && workspaceId.length > 0
        && followupPrompts.every((prompt) => !prompt.includes(conversationId) && !prompt.includes(workspaceId)),
      followupPrompts,
    ),
    check(
      "dependent_followups_used_no_tools",
      (turns.continuityFollowupOne?.tools?.completedCards ?? []).length === 0
        && (turns.continuityFollowupTwo?.tools?.completedCards ?? []).length === 0,
      {
        first: turns.continuityFollowupOne?.tools?.completedCards?.map((card) => card.headline),
        second: turns.continuityFollowupTwo?.tools?.completedCards?.map((card) => card.headline),
      },
    ),
    check(
      "first_followup_preserved_identity",
      followupIdentity?.conversationId === conversationId && followupIdentity?.workspaceId === workspaceId,
      followupIdentity?.source ?? null,
    ),
    check(
      "second_followup_derived_from_prior_identity",
      followupDerived?.same === (conversationId === workspaceId)
        && followupDerived?.conversationLength === conversationId.length
        && followupDerived?.workspaceLength === workspaceId.length,
      followupDerived?.source ?? null,
    ),
    check(
      "durable_transcript_preserves_turn_order",
      transcriptTail.length === modelPrompts.length
        && transcriptTail.every((pair, index) => pair.user === modelPrompts[index] && pair.assistant.trim().length > 0),
      { promptCount: modelPrompts.length, transcriptTail },
    ),
  ];

  const checks = [
    ...providerChecks,
    ...actionChecks,
    ...isolationChecks,
    ...backgroundChecks,
    ...capabilityChecks,
    ...continuityChecks,
  ];
  const eventOrder = {
    pass: [
      results.backgroundStart,
      results.backgroundRunningCheck,
      results.backgroundStatus,
      results.capability,
      results.continuitySeed,
      results.continuityFollowupOne,
      results.continuityFollowupTwo,
      results.backgroundFinalCheck,
    ].every((entry, index, entries) => entry !== null && (index === 0 || entries[index - 1].sequence < entry.sequence)),
    events: [
      { id: "background_started", source: "slash receipt", sequence: results.backgroundStart?.sequence ?? -1 },
      { id: "background_running", source: "slash receipt", sequence: results.backgroundRunningCheck?.sequence ?? -1 },
      { id: "status_question", source: "PTY action and tool receipt", sequence: results.backgroundStatus?.sequence ?? -1 },
      { id: "capability_question", source: "PTY action and status receipts", sequence: results.capability?.sequence ?? -1 },
      { id: "continuity_seed", source: "PTY action and memory-status receipt", sequence: results.continuitySeed?.sequence ?? -1 },
      { id: "dependent_followup_one", source: "PTY action and assistant turn", sequence: results.continuityFollowupOne?.sequence ?? -1 },
      { id: "dependent_followup_two", source: "PTY action and assistant turn", sequence: results.continuityFollowupTwo?.sequence ?? -1 },
      { id: "background_completed", source: "slash and durable receipts", sequence: results.backgroundFinalCheck?.sequence ?? -1 },
    ],
  };

  return {
    version: 1,
    mode: RCCP_ORACLE_MODE,
    pass: checks.every((entry) => entry.pass) && eventOrder.pass,
    evaluatedFrom: "real-pty-raw-output-hash-chained-input-actions-completed-tool-cards-and-durable-session-receipts",
    promptTextUsedAsSemanticEvidence: false,
    checks,
    eventOrder,
    providerProvenance: provider,
    semantic: {
      background: {
        taskId: start?.id ?? null,
        statusAtQuestion: inspectedStatus || null,
        finalStatus: finalTask?.status ?? null,
        artifactId: finalArtifact?.id ?? null,
      },
      capability: {
        observedToolNames: sortedStrings(actualToolNames),
        observedReceiptProtocols: sortedStrings(STATUS_PROTOCOLS),
        observedPosture: turns.capability?.posture ?? null,
        report: capabilityReport?.source ?? null,
      },
      continuity: {
        conversationId,
        workspaceId,
        firstFollowup: followupIdentity?.source ?? null,
        secondFollowup: followupDerived?.source ?? null,
      },
    },
  };
}

export function scoreRccpArtifacts(input) {
  const evidence = buildRccpEvidence(input);
  return { evidence, oracle: evaluateRccpEvidence(evidence) };
}
