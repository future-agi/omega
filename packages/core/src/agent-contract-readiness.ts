/**
 * One contract-readiness evaluation, shared by every surface that decides
 * whether an agent can run.
 *
 * `omega run` built the contract with the provider, tool AND skill registries;
 * `omega contract` left out skills; `omega release create` left out both. The
 * same scaffold was therefore "blocked, 4 unregistered tools and 3 unregistered
 * skills" to the runtime and "ready" to the release record, which then scored
 * 100/100 `promotable` and promoted to staging (OMEGA-QA-017).
 *
 * A release binds a spec, not a live process, so callers still choose their
 * registries - but they choose them ONCE, here, and every consumer reads the
 * same typed verdict.
 */
import {
  assertAgentContractPolicy,
  assertAgentContractReady,
  createAgentContract,
  evaluateAgentContractPolicy,
  type AgentContract,
  type AgentContractCapability,
  type AgentContractOptions,
  type AgentContractPolicy,
  type AgentContractPolicyResult
} from "./agent-contract.js";
import type { AgentSpec, JsonObject } from "./types.js";

export type AgentContractReadinessStatus = "ready" | "degraded" | "blocked";

export type AgentContractReadinessReasonCode =
  | "contract.blocked"
  | "contract.degraded"
  | "model.unresolved"
  | "tool.unregistered"
  | "skill.unregistered"
  | "handoff.unregistered"
  | "contract_policy.failed"
  | "evidence.evals_missing";

export interface AgentContractReadinessReason {
  readonly code: AgentContractReadinessReasonCode;
  readonly severity: "error" | "warning";
  /** JSON path into the AgentSpec, e.g. `$.tools[0]`. */
  readonly path: string;
  readonly message: string;
}

export interface AgentContractReadiness {
  /** False when this agent must not be released or promoted. */
  readonly ready: boolean;
  readonly status: AgentContractReadinessStatus;
  /**
   * Whether `OmegaRuntime` would accept this agent: exactly the conditions
   * `assertAgentContractReady` and `assertAgentContractPolicy` enforce.
   */
  readonly runnable: boolean;
  readonly contract: AgentContract;
  readonly contractPolicy?: AgentContractPolicyResult;
  readonly reasons: readonly AgentContractReadinessReason[];
  readonly summary: string;
}

export interface AgentContractReadinessOptions extends AgentContractOptions {
  /** Contract policy to evaluate alongside the contract. */
  readonly contractPolicy?: AgentContractPolicy | undefined;
  /** When true, an agent with no passing eval evidence is not ready. */
  readonly requireEvalEvidence?: boolean | undefined;
  /** Number of passing eval results bound to the release. */
  readonly passingEvalCount?: number | undefined;
}

/**
 * Evaluates whether an agent spec is fit to run, release and promote.
 *
 * Pass the same registries the runtime would use. Anything the runtime would
 * refuse to start is `runnable: false` here, and anything a release must not
 * promote is `ready: false`.
 */
export function evaluateAgentContractReadiness(
  agent: AgentSpec,
  options: AgentContractReadinessOptions = {}
): AgentContractReadiness {
  const contract = createAgentContract(agent, contractOptions(options));
  return agentContractReadinessFromContract(contract, options);
}

/** Same verdict from an already-built contract, for callers that hold one. */
export function agentContractReadinessFromContract(
  contract: AgentContract,
  options: Pick<AgentContractReadinessOptions, "contractPolicy" | "requireEvalEvidence" | "passingEvalCount"> = {}
): AgentContractReadiness {
  const contractPolicy = options.contractPolicy !== undefined
    ? evaluateAgentContractPolicy(contract, options.contractPolicy)
    : undefined;
  const reasons = [
    ...contractReasons(contract),
    ...policyReasons(contractPolicy),
    ...evidenceReasons(options)
  ];
  const runnable = contract.status !== "blocked" && contractPolicy?.status !== "failed";
  const blocking = reasons.some((reason) => reason.severity === "error");
  const status: AgentContractReadinessStatus = blocking
    ? "blocked"
    : contract.status === "degraded" || reasons.length > 0
      ? "degraded"
      : "ready";
  return {
    ready: !blocking,
    status,
    runnable,
    contract,
    ...(contractPolicy !== undefined ? { contractPolicy } : {}),
    reasons,
    summary: readinessSummary(status, runnable, reasons)
  };
}

/** Throws with every blocking reason when the agent must not be released. */
export function assertAgentContractReadiness(readiness: AgentContractReadiness): void {
  if (readiness.ready) {
    return;
  }
  const errors = readiness.reasons.filter((reason) => reason.severity === "error");
  throw new AgentContractNotReadyError(readiness, errors);
}

/** Raised when a release or promotion is refused for contract reasons. */
export class AgentContractNotReadyError extends Error {
  constructor(
    readonly readiness: AgentContractReadiness,
    readonly blockingReasons: readonly AgentContractReadinessReason[]
  ) {
    super(
      `Agent contract is not release ready:\n${blockingReasons
        .map((reason) => `${reason.path}: ${reason.message}`)
        .join("\n")}`
    );
    this.name = "AgentContractNotReadyError";
  }
}

/** Receipt shape for CLI, API and release evidence. */
export function summarizeAgentContractReadiness(readiness: AgentContractReadiness): JsonObject {
  return {
    ready: readiness.ready,
    status: readiness.status,
    runnable: readiness.runnable,
    contractId: readiness.contract.id,
    contractStatus: readiness.contract.status,
    contractFingerprint: readiness.contract.fingerprint,
    ...(readiness.contractPolicy !== undefined
      ? { contractPolicyId: readiness.contractPolicy.id, contractPolicyStatus: readiness.contractPolicy.status }
      : {}),
    reasonCount: readiness.reasons.length,
    reasons: readiness.reasons.map((reason) => ({ ...reason })),
    summary: readiness.summary
  };
}

export function formatAgentContractReadiness(readiness: AgentContractReadiness): string {
  return [
    `Agent contract readiness: ${readiness.status}${readiness.ready ? "" : " (not releasable)"}`,
    `Runnable: ${readiness.runnable ? "yes" : "no"}`,
    `Contract: ${readiness.contract.id} (${readiness.contract.status})`,
    ...(readiness.contractPolicy !== undefined
      ? [`Contract policy: ${readiness.contractPolicy.status}`]
      : []),
    ...(readiness.reasons.length > 0
      ? ["Reasons:", ...readiness.reasons.map((reason) => `- ${reason.severity.toUpperCase()} ${reason.code} ${reason.path}: ${reason.message}`)]
      : ["Reasons: none"])
  ].join("\n");
}

/** Mirrors the runtime's own pre-flight so both refuse on identical grounds. */
export function assertAgentContractRunnable(readiness: AgentContractReadiness): void {
  assertAgentContractReady(readiness.contract);
  if (readiness.contractPolicy !== undefined) {
    assertAgentContractPolicy(readiness.contractPolicy);
  }
}

function contractOptions(options: AgentContractReadinessOptions): AgentContractOptions {
  return {
    ...(options.providers !== undefined ? { providers: options.providers } : {}),
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    ...(options.agents !== undefined ? { agents: options.agents } : {}),
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {})
  };
}

function contractReasons(contract: AgentContract): AgentContractReadinessReason[] {
  const reasons: AgentContractReadinessReason[] = [
    ...capabilityReasons(contract.tools, "tools", "tool.unregistered", "tool"),
    ...capabilityReasons(contract.skills, "skills", "skill.unregistered", "skill"),
    ...capabilityReasons(contract.handoffs, "handoffs", "handoff.unregistered", "handoff")
  ];
  if (contract.model.status === "missing") {
    reasons.push({
      code: "model.unresolved",
      severity: "error",
      path: "$.model",
      message: `No provider resolves model '${contract.model.id}'.`
    });
  }
  if (contract.status === "blocked" && reasons.every((reason) => reason.severity !== "error")) {
    // Blocked for a reason the capability walk does not name; carry the
    // contract's own errors so nothing is lost.
    for (const issue of contract.issues.filter((item) => item.severity === "error")) {
      reasons.push({
        code: "contract.blocked",
        severity: "error",
        path: issue.path,
        message: issue.message
      });
    }
  }
  // A degraded contract is carried by `status`, not by a synthetic reason:
  // `reasons` names things a caller can act on, one per declared capability.
  return reasons;
}

function capabilityReasons(
  capabilities: readonly AgentContractCapability[],
  field: string,
  code: AgentContractReadinessReasonCode,
  label: string
): AgentContractReadinessReason[] {
  return capabilities.flatMap((capability, index) =>
    capability.status === "missing"
      ? [{
        code,
        severity: "error" as const,
        path: `$.${field}[${index}]`,
        message: `No ${label} is registered for '${capability.id}'.`
      }]
      : []
  );
}

function policyReasons(result: AgentContractPolicyResult | undefined): AgentContractReadinessReason[] {
  if (result === undefined || result.status !== "failed") {
    return [];
  }
  return [{
    code: "contract_policy.failed",
    severity: "error",
    path: "$",
    message: `Contract policy ${result.id} failed.`
  }];
}

function evidenceReasons(
  options: Pick<AgentContractReadinessOptions, "requireEvalEvidence" | "passingEvalCount">
): AgentContractReadinessReason[] {
  if (options.requireEvalEvidence !== true || (options.passingEvalCount ?? 0) > 0) {
    return [];
  }
  return [{
    code: "evidence.evals_missing",
    severity: "error",
    path: "$",
    message: "Release policy requires eval evidence, but no passing eval result is bound to this release."
  }];
}

function readinessSummary(
  status: AgentContractReadinessStatus,
  runnable: boolean,
  reasons: readonly AgentContractReadinessReason[]
): string {
  if (status === "ready") {
    return "Agent contract is ready: every declared capability resolves and policy evidence passes.";
  }
  const errors = reasons.filter((reason) => reason.severity === "error").length;
  const runnableNote = runnable ? "" : " The agent cannot run.";
  return `Agent contract is ${status} with ${errors} blocking reason${errors === 1 ? "" : "s"}.${runnableNote}`;
}
