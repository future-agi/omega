import { createHash } from "node:crypto";
import {
  OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL,
  OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
  applyAgentSpecModification,
  isAgentSpecModificationProposal,
  parseAgentSpec,
  parseOmegaAdaptationPromotionGate,
  type AgentSpecAvailableTool,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationProposal,
  type AppliedAgentSpecModification,
  type ApplyAgentSpecModificationInput,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type JsonObject,
  type JsonValue,
  type OmegaAdaptationPromotionGate,
  type OmegaAgent,
  type OmegaHoldoutResult,
  type TraceEvent
} from "@omega/core";
import { applyRecursiveSelfImprovement } from "../chat-rsi.js";

export const CHAT_RSI_PROMOTION_ENVELOPE_PROTOCOL =
  "omega-chat-rsi-promotion-envelope/v1" as const;
export const CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY =
  "rsiPromotionEnvelope" as const;

/**
 * Compatibility export for callers that import the old constant name. The
 * value now points at the versioned envelope; a plain AgentSpec is never read.
 */
export const CHAT_RSI_AGENT_SPEC_METADATA_KEY =
  CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY;
export const CHAT_RSI_ROLLBACK_REF_METADATA_KEY = "rollbackRef" as const;

const ENVELOPE_VERSION = 1;
const SHA256_HEX = /^[a-f0-9]{64}$/;
/** Highest `learning.promoteAfter` a persisted promotion is replayed for (each run is one gate replay). */
const MAX_REPLAYED_PASSING_RUNS = 64;
const PROMOTION_NOT_AUTHORIZED_SUMMARY =
  "[RSI] improved: none (promotion not durably authorized)";
const AGENT_SPEC_KEYS = new Set([
  "id",
  "name",
  "instructions",
  "model",
  "version",
  "description",
  "temperature",
  "modalities",
  "tools",
  "toolConcurrency",
  "reliabilityPolicy",
  "skills",
  "handoffs",
  "handoffPolicies",
  "memory",
  "memoryConflictPolicy",
  "learning",
  "sandbox",
  "guardrails",
  "promptCaching",
  "metadata"
]);

export function restoreRsiAgentSpec(
  record: DurableRunRecord,
  agentId: string
): AgentSpec | undefined {
  try {
    return validatePromotionEnvelope(
      record.metadata?.[CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY],
      agentId
    );
  } catch {
    return undefined;
  }
}

export async function persistRsiAgentSpec(
  store: DurableRunStore,
  recordId: string,
  spec: AgentSpec,
  promotion: AppliedAgentSpecModification
): Promise<boolean> {
  return persistAuthorizedRsiAgentSpec(
    store,
    recordId,
    spec,
    promotion,
    undefined
  );
}

interface LivePromotionAuthorization {
  consume(promotion: AppliedAgentSpecModification): boolean;
}

async function persistAuthorizedRsiAgentSpec(
  store: DurableRunStore,
  recordId: string,
  spec: AgentSpec,
  promotion: AppliedAgentSpecModification,
  authorization: LivePromotionAuthorization | undefined
): Promise<boolean> {
  try {
    /*
     * Core receipts are deterministic data and currently expose no live
     * provenance assertion. Only the exact governed call can close over the
     * live receipt and issue the one-shot authorization consumed here. Direct,
     * cloned, reconstructed, and cross-turn receipts fail before durable I/O.
     */
    if (authorization?.consume(promotion) !== true) {
      return false;
    }

    const envelope = createPromotionEnvelope(spec, promotion);
    if (envelope === undefined) {
      return false;
    }

    const updated = await store.update(recordId, {
      metadata: {
        [CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY]: envelope
      }
    });
    const persisted = updated.metadata?.[CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY];
    return (
      jsonEquals(persisted, envelope) &&
      restoreRsiAgentSpec(updated, spec.id) !== undefined
    );
  } catch {
    return false;
  }
}

export interface ApplyGovernedChatRsiTurnInput {
  readonly agent: OmegaAgent;
  /** Uncomposed mutable spec. Runtime-owned completion instructions are reapplied by the caller. */
  readonly memberBaseAgentSpec: AgentSpec;
  readonly traceEvents: readonly TraceEvent[];
  readonly store: DurableRunStore;
  readonly recordId: string;
  /** Caller-supplied proposal timestamp for deterministic governed runs. */
  readonly at?: string;
  /** Host-owned candidate evaluation. Without it, RSI remains proposal-only. */
  readonly gateInput?: ApplyAgentSpecModificationInput;
  /** Optional criteria overriding the chat RSI defaults. */
  readonly criteria?: AgentSpecModificationCriteria;
  /** Optional filtered tool inventory forwarded for live fallback selection. */
  readonly availableTools?: readonly AgentSpecAvailableTool[];
}

export interface ApplyGovernedChatRsiTurnResult {
  readonly improvedAgent: OmegaAgent;
  readonly memberBaseAgentSpec: AgentSpec;
  readonly summary: string;
  readonly applied: boolean;
  /**
   * This turn's gate result, when a `gateInput` was given and a change was proposed: promoted, rejected,
   * or held because the spec's `learning.promoteAfter` wants more qualifying runs. A host that evaluates
   * candidates passes the held ones back as `gateInput.priorAttempts` on later turns.
   */
  readonly attempt?: AppliedAgentSpecModification;
}

/**
 * The one governed post-turn RSI path shared by classic chat and the live TUI:
 * derive measured signals, pass the promotion gate, adopt only a promoted spec,
 * and atomically persist its evidence-bound promotion envelope.
 */
export async function applyGovernedChatRsiTurn(
  input: ApplyGovernedChatRsiTurnInput
): Promise<ApplyGovernedChatRsiTurnResult> {
  try {
    const rsi = applyRecursiveSelfImprovement({
      agent: { ...input.agent, spec: input.memberBaseAgentSpec },
      traceEvents: input.traceEvents,
      ...(input.at !== undefined ? { at: input.at } : {}),
      ...(input.gateInput !== undefined ? { gateInput: input.gateInput } : {}),
      ...(input.criteria !== undefined ? { criteria: input.criteria } : {}),
      ...(input.availableTools !== undefined ? { availableTools: input.availableTools } : {})
    });
    if (input.gateInput === undefined) {
      return {
        improvedAgent: input.agent,
        memberBaseAgentSpec: input.memberBaseAgentSpec,
        summary: proposalOnlySummary(
          rsi.summary,
          rsi.outcome.proposal.changes.length > 0
        ),
        applied: false
      };
    }
    if (rsi.applied) {
      const promotion = rsi.outcome.applied;
      if (promotion === undefined) {
        return unchangedRsiResult(input);
      }

      /*
       * Resolve caller-owned values before issuing authority. Any throwing
       * accessor therefore fails before a capability exists, and the
       * capability itself never escapes this invocation.
       */
      const store = input.store;
      const recordId = input.recordId;
      const promotedSpec = rsi.improvedAgent.spec;
      const authorization = authorizeLivePromotionReceipt(promotion);
      const persisted = await persistAuthorizedRsiAgentSpec(
        store,
        recordId,
        promotedSpec,
        promotion,
        authorization
      );
      if (!persisted) {
        return unchangedRsiResult(input);
      }
    }
    return {
      improvedAgent: rsi.improvedAgent,
      memberBaseAgentSpec: rsi.applied
        ? rsi.improvedAgent.spec
        : input.memberBaseAgentSpec,
      summary: rsi.summary,
      applied: rsi.applied,
      ...(rsi.outcome.applied !== undefined ? { attempt: rsi.outcome.applied } : {})
    };
  } catch {
    return unchangedRsiResult(input);
  }
}

function authorizeLivePromotionReceipt(
  issuedPromotion: AppliedAgentSpecModification
): LivePromotionAuthorization {
  let available = true;
  return {
    consume(promotion) {
      const authorized = available && promotion === issuedPromotion;
      available = false;
      return authorized;
    }
  };
}

function proposalOnlySummary(
  summary: string,
  hasProposal: boolean
): string {
  if (!hasProposal || summary.startsWith("[RSI] proposal pending evaluation:")) {
    return summary;
  }
  const promotedPrefix = "[RSI] improved:";
  const detail = summary.startsWith(promotedPrefix)
    ? summary.slice(promotedPrefix.length).trim()
    : "candidate requires evaluation";
  return `[RSI] proposal pending evaluation: ${detail}`;
}

function unchangedRsiResult(
  input: ApplyGovernedChatRsiTurnInput
): ApplyGovernedChatRsiTurnResult {
  return {
    improvedAgent: input.agent,
    memberBaseAgentSpec: input.memberBaseAgentSpec,
    summary: PROMOTION_NOT_AUTHORIZED_SUMMARY,
    applied: false
  };
}

function createPromotionEnvelope(
  spec: AgentSpec,
  promotion: AppliedAgentSpecModification
): JsonObject | undefined {
  const specJson = strictJsonObject(spec);
  const promotionJson = strictJsonObject(promotion);
  if (
    specJson === undefined ||
    promotionJson === undefined ||
    promotionJson["protocol"] !== OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL ||
    promotionJson["decision"] !== "promote" ||
    typeof promotionJson["fingerprint"] !== "string" ||
    !jsonEquals(promotionJson["spec"], specJson)
  ) {
    return undefined;
  }

  const rollback = jsonObject(promotionJson["rollback"]);
  if (
    rollback === undefined ||
    typeof rollback["resultSpecFingerprint"] !== "string" ||
    promotionJson["proposal"] === undefined ||
    promotionJson["gate"] === undefined
  ) {
    return undefined;
  }

  const passingRuns = jsonObject(promotionJson["passingRuns"]);
  const promotionReceipt: JsonObject = {
    protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
    decision: "promote",
    proposal: promotionJson["proposal"],
    gate: promotionJson["gate"],
    resultSpecSha256: rollback["resultSpecFingerprint"],
    ...(passingRuns !== undefined ? { passingRuns } : {}),
    fingerprint: promotionJson["fingerprint"]
  };
  const payload: JsonObject = {
    protocol: CHAT_RSI_PROMOTION_ENVELOPE_PROTOCOL,
    version: ENVELOPE_VERSION,
    spec: specJson,
    specSha256: hashJson(specJson),
    promotionReceipt,
    rollbackRef: rollback
  };
  const envelope: JsonObject = {
    ...payload,
    fingerprint: hashJson(payload)
  };
  return validatePromotionEnvelope(envelope, spec.id) === undefined
    ? undefined
    : envelope;
}

function validatePromotionEnvelope(
  value: unknown,
  agentId: string
): AgentSpec | undefined {
  const envelope = strictJsonObject(value);
  if (
    envelope === undefined ||
    !hasExactKeys(envelope, [
      "protocol",
      "version",
      "spec",
      "specSha256",
      "promotionReceipt",
      "rollbackRef",
      "fingerprint"
    ]) ||
    envelope["protocol"] !== CHAT_RSI_PROMOTION_ENVELOPE_PROTOCOL ||
    envelope["version"] !== ENVELOPE_VERSION ||
    typeof envelope["specSha256"] !== "string" ||
    typeof envelope["fingerprint"] !== "string"
  ) {
    return undefined;
  }

  const specJson = jsonObject(envelope["spec"]);
  const spec = parseRestorableAgentSpec(specJson);
  if (
    specJson === undefined ||
    spec === undefined ||
    spec.id !== agentId ||
    !SHA256_HEX.test(envelope["specSha256"]) ||
    envelope["specSha256"] !== hashJson(specJson)
  ) {
    return undefined;
  }

  const receipt = jsonObject(envelope["promotionReceipt"]);
  const rollbackJson = jsonObject(envelope["rollbackRef"]);
  if (
    receipt === undefined ||
    rollbackJson === undefined ||
    !hasExactKeys(receipt, [
      "protocol",
      "decision",
      "proposal",
      "gate",
      "resultSpecSha256",
      "fingerprint"
    ], ["passingRuns"]) ||
    receipt["protocol"] !== OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL ||
    receipt["decision"] !== "promote" ||
    typeof receipt["resultSpecSha256"] !== "string" ||
    typeof receipt["fingerprint"] !== "string" ||
    !SHA256_HEX.test(receipt["resultSpecSha256"]) ||
    !SHA256_HEX.test(receipt["fingerprint"])
  ) {
    return undefined;
  }

  const proposal = parsePromotionProposal(receipt["proposal"]);
  const gate = proposal === undefined
    ? undefined
    : parsePromotionGate(receipt["gate"], proposal);
  const rollback = parseRollbackRef(rollbackJson);
  if (
    proposal === undefined ||
    gate === undefined ||
    rollback === undefined ||
    proposal.agentId !== agentId ||
    rollback.priorSpec.id !== agentId ||
    proposal.baselineSpecFingerprint !== rollback.priorSpecFingerprint ||
    rollback.resultSpecFingerprint !== envelope["specSha256"] ||
    receipt["resultSpecSha256"] !== envelope["specSha256"]
  ) {
    return undefined;
  }

  // A spec with learning.promoteAfter N was promoted on its Nth qualifying comparison: replay the gate
  // that many times, each run given the runs before it, and the last must reproduce the receipt.
  const passingRuns = parsePassingRuns(receipt["passingRuns"]);
  if (passingRuns === null) {
    return undefined;
  }
  let replayed: AppliedAgentSpecModification;
  try {
    const gateInput = gateInputFromReceipt(gate);
    const attempts: AppliedAgentSpecModification[] = [];
    replayed = applyAgentSpecModification(rollback.priorSpec, proposal, gateInput);
    for (let run = 1; run < (passingRuns?.counted ?? 1); run += 1) {
      attempts.push(replayed);
      replayed = applyAgentSpecModification(rollback.priorSpec, proposal, {
        ...gateInput,
        priorAttempts: attempts
      });
    }
  } catch {
    return undefined;
  }

  if (
    replayed.decision !== "promote" ||
    replayed.fingerprint !== receipt["fingerprint"] ||
    !jsonEquals(replayed.gate, gate) ||
    !jsonEquals(replayed.spec, specJson) ||
    !jsonEquals(replayed.rollback, rollbackJson)
  ) {
    return undefined;
  }

  const payload: JsonObject = {
    protocol: envelope["protocol"],
    version: envelope["version"],
    spec: specJson,
    specSha256: envelope["specSha256"],
    promotionReceipt: receipt,
    rollbackRef: rollbackJson
  };
  if (
    !SHA256_HEX.test(envelope["fingerprint"]) ||
    envelope["fingerprint"] !== hashJson(payload)
  ) {
    return undefined;
  }

  return spec;
}

function parseRestorableAgentSpec(value: unknown): AgentSpec | undefined {
  const json = strictJsonObject(value);
  if (
    json === undefined ||
    Object.keys(json).some((key) => !AGENT_SPEC_KEYS.has(key))
  ) {
    return undefined;
  }

  let spec: AgentSpec;
  try {
    spec = parseAgentSpec(json);
  } catch {
    return undefined;
  }

  if (
    !nonBlank(spec.id) ||
    !nonBlank(spec.name) ||
    !nonBlank(spec.instructions) ||
    !nonBlank(spec.model) ||
    (spec.tools !== undefined && (
      spec.tools.some((tool) => !nonBlank(tool)) ||
      new Set(spec.tools).size !== spec.tools.length
    )) ||
    (spec.temperature !== undefined && !Number.isFinite(spec.temperature)) ||
    (spec.toolConcurrency !== undefined && (
      !Number.isInteger(spec.toolConcurrency) ||
      spec.toolConcurrency < 1
    )) ||
    (json["metadata"] !== undefined && jsonObject(json["metadata"]) === undefined) ||
    !validReliabilityPolicy(json["reliabilityPolicy"]) ||
    !validMemoryConflictPolicy(json["memoryConflictPolicy"])
  ) {
    return undefined;
  }
  return spec;
}

function parsePromotionProposal(
  value: unknown
): AgentSpecModificationProposal | undefined {
  const json = strictJsonObject(value);
  if (
    json === undefined ||
    !hasExactKeys(
      json,
      [
        "protocol",
        "agentId",
        "baselineSpecFingerprint",
        "proposedAt",
        "changes",
        "fingerprint",
        "summary"
      ],
      ["fallbackRefusals"]
    ) ||
    !isAgentSpecModificationProposal(json) ||
    json["protocol"] !== OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL ||
    !nonBlank(json["agentId"]) ||
    typeof json["baselineSpecFingerprint"] !== "string" ||
    !SHA256_HEX.test(json["baselineSpecFingerprint"]) ||
    !isIsoTimestamp(json["proposedAt"]) ||
    typeof json["fingerprint"] !== "string" ||
    !SHA256_HEX.test(json["fingerprint"]) ||
    typeof json["summary"] !== "string" ||
    !validFallbackRefusals(json["fallbackRefusals"]) ||
    !Array.isArray(json["changes"]) ||
    json["changes"].length === 0 ||
    !json["changes"].every(validProposalChange)
  ) {
    return undefined;
  }

  const expectedFingerprint = hashJson({
    protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
    agentId: json["agentId"],
    baselineSpecFingerprint: json["baselineSpecFingerprint"],
    changes: json["changes"]
  });
  const expectedSummary =
    `${json["changes"].length} proposed change(s) for agent "${json["agentId"]}": ` +
    json["changes"].map((change) => {
      const object = jsonObject(change);
      return object?.["kind"];
    }).join(", ");
  if (
    json["fingerprint"] !== expectedFingerprint ||
    json["summary"] !== expectedSummary
  ) {
    return undefined;
  }
  return json;
}

function parsePromotionGate(
  value: unknown,
  proposal: AgentSpecModificationProposal
): OmegaAdaptationPromotionGate | undefined {
  const json = strictJsonObject(value);
  if (
    json === undefined ||
    !hasExactKeys(json, [
      "protocol",
      "gateId",
      "fingerprint",
      "at",
      "candidateLabel",
      "decision",
      "comparedTasks",
      "improved",
      "regressed",
      "unchanged",
      "unmatched",
      "netImprovement",
      "maxRegressions",
      "minNetImprovement",
      "reasons",
      "metadata"
    ]) ||
    json["protocol"] !== OMEGA_ADAPTATION_PROMOTION_GATE_PROTOCOL ||
    json["decision"] !== "promote" ||
    typeof json["gateId"] !== "string" ||
    typeof json["fingerprint"] !== "string" ||
    !SHA256_HEX.test(json["fingerprint"]) ||
    json["gateId"] !== `adaptation-promotion-${json["fingerprint"].slice(0, 16)}` ||
    !isIsoTimestamp(json["at"]) ||
    json["candidateLabel"] !== `agent-spec-mod:${proposal.fingerprint.slice(0, 16)}` ||
    !isNonNegativeInteger(json["comparedTasks"]) ||
    !isInteger(json["netImprovement"]) ||
    !isNonNegativeInteger(json["maxRegressions"]) ||
    !isInteger(json["minNetImprovement"])
  ) {
    return undefined;
  }

  const improved = uniqueSortedStrings(json["improved"]);
  const regressed = uniqueSortedStrings(json["regressed"]);
  const unchanged = uniqueSortedStrings(json["unchanged"]);
  const unmatched = uniqueSortedStrings(json["unmatched"]);
  const reasons = stringArray(json["reasons"]);
  const metadata = jsonObject(json["metadata"]);
  if (
    improved === undefined ||
    regressed === undefined ||
    unchanged === undefined ||
    unmatched === undefined ||
    reasons === undefined ||
    reasons.length === 0 ||
    metadata === undefined ||
    !hasExactKeys(metadata, [
      "selfModificationProtocol",
      "agentId",
      "proposalFingerprint"
    ]) ||
    metadata["selfModificationProtocol"] !== OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL ||
    metadata["agentId"] !== proposal.agentId ||
    metadata["proposalFingerprint"] !== proposal.fingerprint ||
    json["comparedTasks"] !== improved.length + regressed.length + unchanged.length ||
    json["netImprovement"] !== improved.length - regressed.length ||
    hasOverlap(improved, regressed, unchanged, unmatched) ||
    [...improved, ...regressed, ...unchanged, ...unmatched].some(
      (taskId) => !safeRecordKey(taskId)
    )
  ) {
    return undefined;
  }

  try {
    return parseOmegaAdaptationPromotionGate(json);
  } catch {
    return undefined;
  }
}

function parseRollbackRef(
  value: unknown
): AppliedAgentSpecModification["rollback"] | undefined {
  const json = strictJsonObject(value);
  if (
    json === undefined ||
    !hasExactKeys(json, [
      "opKind",
      "priorSpec",
      "priorSpecFingerprint",
      "resultSpecFingerprint",
      "reason"
    ]) ||
    json["opKind"] !== "restore_agent_spec" ||
    typeof json["priorSpecFingerprint"] !== "string" ||
    typeof json["resultSpecFingerprint"] !== "string" ||
    !SHA256_HEX.test(json["priorSpecFingerprint"]) ||
    !SHA256_HEX.test(json["resultSpecFingerprint"]) ||
    !nonBlank(json["reason"])
  ) {
    return undefined;
  }
  const priorSpec = parseRestorableAgentSpec(json["priorSpec"]);
  const priorSpecJson = strictJsonObject(json["priorSpec"]);
  if (
    priorSpec === undefined ||
    priorSpecJson === undefined ||
    hashJson(priorSpecJson) !== json["priorSpecFingerprint"]
  ) {
    return undefined;
  }
  return {
    opKind: "restore_agent_spec",
    priorSpec,
    priorSpecFingerprint: json["priorSpecFingerprint"],
    resultSpecFingerprint: json["resultSpecFingerprint"],
    reason: json["reason"]
  };
}

/** `undefined` when absent, `null` when malformed, else the receipt's passing-run count. */
function parsePassingRuns(
  value: JsonValue | undefined
): { readonly required: number; readonly counted: number } | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  const json = jsonObject(value);
  if (json === undefined || !hasExactKeys(json, ["required", "counted"])) {
    return null;
  }
  const { required, counted } = json;
  if (
    typeof required !== "number" || typeof counted !== "number" ||
    !Number.isSafeInteger(required) || !Number.isSafeInteger(counted) ||
    required < 2 || counted < required || counted > MAX_REPLAYED_PASSING_RUNS
  ) {
    return null;
  }
  return { required, counted };
}

function gateInputFromReceipt(
  gate: OmegaAdaptationPromotionGate
): ApplyAgentSpecModificationInput {
  const baseline: Record<string, OmegaHoldoutResult> = {};
  const candidate: Record<string, OmegaHoldoutResult> = {};
  for (const taskId of gate.improved) {
    baseline[taskId] = { passed: false };
    candidate[taskId] = { passed: true };
  }
  for (const taskId of gate.regressed) {
    baseline[taskId] = { passed: true };
    candidate[taskId] = { passed: false };
  }
  for (const taskId of gate.unchanged) {
    baseline[taskId] = { passed: false };
    candidate[taskId] = { passed: false };
  }
  for (const taskId of gate.unmatched) {
    baseline[taskId] = { passed: false };
  }
  return {
    baseline,
    candidate,
    maxRegressions: gate.maxRegressions,
    minNetImprovement: gate.minNetImprovement,
    at: gate.at
  };
}

function validProposalChange(value: JsonValue): boolean {
  const change = jsonObject(value);
  if (
    change === undefined ||
    !hasExactKeys(
      change,
      ["kind", "field", "reason", "observed", "threshold", "detail"],
      ["attributionRef"]
    ) ||
    !nonBlank(change["reason"]) ||
    !isNonNegativeNumber(change["observed"]) ||
    !isNonNegativeNumber(change["threshold"]) ||
    !validAttributionRef(change["attributionRef"])
  ) {
    return false;
  }

  const detail = jsonObject(change["detail"]);
  if (detail === undefined || detail["kind"] !== change["kind"]) {
    return false;
  }
  switch (change["kind"]) {
    case "add_fallback_tool":
      return (
        change["field"] === "tools" &&
        hasExactKeys(detail, ["kind", "primaryTool", "fallbackTool"], ["selection"]) &&
        nonBlank(detail["primaryTool"]) &&
        nonBlank(detail["fallbackTool"]) &&
        validFallbackSelection(detail["selection"])
      );
    case "append_instruction":
      return (
        change["field"] === "instructions" &&
        hasExactKeys(detail, ["kind", "sentence", "errorClass"]) &&
        nonBlank(detail["sentence"]) &&
        nonBlank(detail["errorClass"])
      );
    case "adjust_model_route":
      return (
        change["field"] === "model" &&
        hasExactKeys(detail, ["kind", "fromModel", "toModel"]) &&
        nonBlank(detail["fromModel"]) &&
        nonBlank(detail["toModel"])
      );
    case "adjust_tool_concurrency":
      return (
        change["field"] === "toolConcurrency" &&
        hasExactKeys(detail, ["kind", "to"], ["from"]) &&
        (detail["from"] === undefined || isPositiveInteger(detail["from"])) &&
        isPositiveInteger(detail["to"])
      );
    case "tighten_reliability":
      return (
        change["field"] === "reliabilityPolicy" &&
        hasExactKeys(detail, ["kind", "tool", "disposition"]) &&
        nonBlank(detail["tool"]) &&
        detail["disposition"] === "fail_fast"
      );
    default:
      return false;
  }
}

function validAttributionRef(value: JsonValue | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const attribution = jsonObject(value);
  return (
    attribution !== undefined &&
    hasExactKeys(attribution, ["fingerprint", "causeArtifactId"]) &&
    nonBlank(attribution["fingerprint"]) &&
    nonBlank(attribution["causeArtifactId"])
  );
}

function validReliabilityPolicy(value: JsonValue | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const policy = jsonObject(value);
  if (
    policy === undefined ||
    !hasExactKeys(policy, [], ["default", "perTool"]) ||
    (
      policy["default"] !== undefined &&
      policy["default"] !== "forgiving" &&
      policy["default"] !== "fail_fast"
    )
  ) {
    return false;
  }
  if (policy["perTool"] === undefined) {
    return true;
  }
  const perTool = jsonObject(policy["perTool"]);
  return (
    perTool !== undefined &&
    Object.entries(perTool).every(([tool, disposition]) =>
      nonBlank(tool) &&
      (disposition === "forgiving" || disposition === "fail_fast")
    )
  );
}

function validMemoryConflictPolicy(value: JsonValue | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const policy = jsonObject(value);
  return (
    policy !== undefined &&
    hasExactKeys(policy, [], [
      "mode",
      "maxOpenContradictions",
      "maxClusterSize",
      "allowMissingEndpoints",
      "reviewerId"
    ]) &&
    (
      policy["mode"] === undefined ||
      policy["mode"] === "review" ||
      policy["mode"] === "strict"
    ) &&
    (
      policy["maxOpenContradictions"] === undefined ||
      isNonNegativeInteger(policy["maxOpenContradictions"])
    ) &&
    (
      policy["maxClusterSize"] === undefined ||
      isPositiveInteger(policy["maxClusterSize"])
    ) &&
    (
      policy["allowMissingEndpoints"] === undefined ||
      typeof policy["allowMissingEndpoints"] === "boolean"
    ) &&
    (
      policy["reviewerId"] === undefined ||
      nonBlank(policy["reviewerId"])
    )
  );
}

function strictJsonObject(value: unknown): JsonObject | undefined {
  return jsonObject(toStrictJsonValue(value));
}

function toStrictJsonValue(
  value: unknown,
  ancestors: Set<object> = new Set()
): JsonValue | undefined {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    if (
      ancestors.has(value) ||
      Object.getOwnPropertySymbols(value).length > 0 ||
      Object.keys(value).some((key) => !/^(0|[1-9]\d*)$/.test(key))
    ) {
      return undefined;
    }
    ancestors.add(value);
    const result: JsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        ancestors.delete(value);
        return undefined;
      }
      const item = toStrictJsonValue(value[index], ancestors);
      if (item === undefined) {
        ancestors.delete(value);
        return undefined;
      }
      result.push(item);
    }
    ancestors.delete(value);
    return result;
  }
  if (typeof value !== "object" || value === undefined) {
    return undefined;
  }

  const prototype = Object.getPrototypeOf(value);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    ancestors.has(value) ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return undefined;
  }
  ancestors.add(value);
  const result: JsonObject = Object.create(null);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      ancestors.delete(value);
      return undefined;
    }
    if (descriptor.value === undefined) {
      continue;
    }
    const item = toStrictJsonValue(descriptor.value, ancestors);
    if (item === undefined) {
      ancestors.delete(value);
      return undefined;
    }
    result[key] = item;
  }
  ancestors.delete(value);
  return result;
}

function jsonObject(value: JsonValue | undefined): JsonObject | undefined;
function jsonObject(value: unknown): JsonObject | undefined;
function jsonObject(value: unknown): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hashJson(value: JsonValue): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function jsonEquals(left: unknown, right: unknown): boolean {
  const leftJson = toStrictJsonValue(left);
  const rightJson = toStrictJsonValue(right);
  return (
    leftJson !== undefined &&
    rightJson !== undefined &&
    stableJson(leftJson) === stableJson(rightJson)
  );
}

function hasExactKeys(
  value: JsonObject,
  required: readonly string[],
  optional: readonly string[] = []
): boolean {
  const allowed = new Set([...required, ...optional]);
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  );
}

function stringArray(value: JsonValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return undefined;
    }
    result.push(item);
  }
  return result;
}

function uniqueSortedStrings(
  value: JsonValue | undefined
): string[] | undefined {
  const values = stringArray(value);
  if (
    values === undefined ||
    values.some((item) => !nonBlank(item)) ||
    new Set(values).size !== values.length ||
    values.some((item, index) => item !== [...values].sort()[index])
  ) {
    return undefined;
  }
  return values;
}

function hasOverlap(...groups: readonly string[][]): boolean {
  const seen = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      if (seen.has(item)) {
        return true;
      }
      seen.add(item);
    }
  }
  return false;
}

function safeRecordKey(value: string): boolean {
  return value !== "__proto__" && value !== "prototype" && value !== "constructor";
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isIsoTimestamp(value: JsonValue | undefined): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function isInteger(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function isNonNegativeInteger(value: JsonValue | undefined): value is number {
  return isInteger(value) && value >= 0;
}

function isPositiveInteger(value: JsonValue | undefined): value is number {
  return isInteger(value) && value >= 1;
}

function isNonNegativeNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const FALLBACK_REFUSAL_CODES = new Set<string>([
  "no_tool_inventory",
  "spec_tools_absent",
  "no_allowed_fallback",
  "allow_list_names_unavailable_tool",
  "no_fitting_tool",
  "fallback_already_in_spec"
]);

function validFallbackSelection(value: JsonValue | undefined): boolean {
  if (value === undefined) {
    return true;
  }
  const selection = jsonObject(value);
  if (
    selection === undefined ||
    !hasExactKeys(
      selection,
      ["mode", "score", "sharedInputFields", "sharedTerms", "candidates"],
      ["failure", "allowList"]
    ) ||
    selection["mode"] !== "live" ||
    typeof selection["score"] !== "number" ||
    !Number.isFinite(selection["score"]) ||
    selection["score"] < 0 ||
    selection["score"] > 1 ||
    !isPositiveInteger(selection["candidates"]) ||
    (selection["failure"] !== undefined && !nonEmptyString(selection["failure"]))
  ) {
    return false;
  }
  const sharedInputFields = stringArray(selection["sharedInputFields"]);
  const sharedTerms = stringArray(selection["sharedTerms"]);
  if (
    sharedInputFields === undefined ||
    sharedTerms === undefined ||
    sharedTerms.some((term) => !nonBlank(term))
  ) {
    return false;
  }
  if (selection["allowList"] !== undefined) {
    const allowList = stringArray(selection["allowList"]);
    if (
      allowList === undefined ||
      allowList.length === 0 ||
      allowList.some((name) => !nonEmptyString(name))
    ) {
      return false;
    }
  }
  return true;
}

function validFallbackRefusals(
  value: JsonValue | AgentSpecModificationProposal["fallbackRefusals"] | undefined
): boolean {
  if (value === undefined) {
    return true;
  }
  if (!Array.isArray(value) || value.length === 0) {
    return false;
  }
  const items: readonly unknown[] = value;
  return items.every((item) => {
    const refusal = jsonObject(item);
    return (
      refusal !== undefined &&
      hasExactKeys(refusal, ["primaryTool", "code", "reason"]) &&
      nonEmptyString(refusal["primaryTool"]) &&
      typeof refusal["code"] === "string" &&
      FALLBACK_REFUSAL_CODES.has(refusal["code"]) &&
      nonBlank(refusal["reason"])
    );
  });
}
