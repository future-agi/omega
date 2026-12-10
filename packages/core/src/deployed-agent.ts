/**
 * Deployed-agent continual self-improvement — Phase 1: deployment record + experience capture.
 *
 * Program: omega-living-agents (docs/programs/omega-living-agents/). The PRODUCT self-improvement: a user deploys
 * their agent on Omega infra and it improves over time from its OWN execution-graded experience — WITHOUT forging
 * new organs (improvement = spec/memory/route/policy adaptation on the existing organ substrate, gated by the one
 * law: execution against reality, never a producer-generated measure). This is distinct from the internal RSI.
 *
 * This module is Phase 1 only: the typed `DeployedAgent` deployment record + a tenant-ISOLATED `AgentExperience`
 * store. The learning cycle (Phase 2), the promotion gate (Phase 3), and the infra/surface (Phase 4/5) compose
 * the existing self-learning machinery on top of this; nothing here makes a model call or mutates an agent.
 */

import type { JsonValue } from "./types.js";

/**
 * How a served run is graded — the PRODUCER-INDEPENDENT success signal the promotion gate (Phase 3) will use.
 * It is execution-grounded by construction: the score comes from running a real check, not the agent's opinion.
 */
export type SuccessSignal =
  | { readonly kind: "tool-success" } // the run's terminal tool/command exited 0
  | { readonly kind: "test-command"; readonly command: string } // run this; exit 0 = pass
  | { readonly kind: "accept-callback" } // an external accept/reject (e.g. user thumbs, downstream check)
  | { readonly kind: "explicit-reward" }; // a numeric reward supplied per run

export interface DeployedAgent {
  readonly agentId: string;
  /** tenant isolation key (user/workspace/org) — experiences + versions are partitioned by this. */
  readonly tenantScope: string;
  /** the agent's behavioral spec (instructions/policy) — the thing the learning cycle adapts. */
  readonly spec: string;
  readonly tools: readonly string[];
  readonly successSignal: SuccessSignal;
  /** the active version id the deployment currently serves (advances only via the Phase-3 gate). */
  readonly activeVersion: string;
  readonly createdAt: string;
}

export interface DeployedAgentInput {
  readonly agentId: string;
  readonly tenantScope: string;
  readonly spec: string;
  readonly tools?: readonly string[];
  readonly successSignal: SuccessSignal;
  /** ISO timestamp; passed in (Date.now() is unavailable in some contexts and must not break determinism). */
  readonly createdAt: string;
}

const OUTCOMES = new Set<string>(["success", "failure", "unknown"]);
const SIGNAL_KINDS = new Set(["tool-success", "test-command", "accept-callback", "explicit-reward"]);

/** Construct a deployment record. activeVersion starts at "v0" (the un-improved baseline). */
export function deployAgent(input: DeployedAgentInput): DeployedAgent {
  const agentId = String(input.agentId ?? "").trim();
  const tenantScope = String(input.tenantScope ?? "").trim();
  const spec = String(input.spec ?? "").trim();
  if (agentId === "") throw new Error("deployAgent: agentId is required");
  if (tenantScope === "") throw new Error("deployAgent: tenantScope is required (tenant isolation key)");
  if (spec === "") throw new Error("deployAgent: spec is required");
  if (!input.successSignal || !SIGNAL_KINDS.has(input.successSignal.kind)) {
    throw new Error("deployAgent: a valid successSignal is required (the producer-independent grade)");
  }
  if (input.successSignal.kind === "test-command" && !String(input.successSignal.command ?? "").trim()) {
    throw new Error("deployAgent: test-command successSignal needs a command");
  }
  return {
    agentId,
    tenantScope,
    spec,
    tools: input.tools ? [...input.tools] : [],
    successSignal: input.successSignal,
    activeVersion: "v0",
    createdAt: input.createdAt
  };
}

/** One served task's experience — the raw material the learning cycle consolidates. */
export interface AgentExperience {
  readonly agentId: string;
  readonly tenantScope: string;
  /** the agent version that served this run. */
  readonly version: string;
  readonly input: string;
  /** pointer to the full trace (kept out-of-band so the store stays small). */
  readonly traceRef?: string;
  readonly outcome: "success" | "failure" | "unknown";
  /** the execution-grounded score from the success signal (when checkable). undefined ⇒ no usable signal. */
  readonly executedScore?: number;
  readonly metadata?: JsonValue;
  readonly at: string;
}

export interface AgentExperienceInput {
  readonly agentId: string;
  readonly tenantScope: string;
  readonly version: string;
  readonly input: string;
  readonly traceRef?: string;
  readonly outcome: "success" | "failure" | "unknown";
  readonly executedScore?: number;
  readonly metadata?: JsonValue;
  readonly at: string;
}

export interface ExperienceReadFilter {
  readonly agentId?: string;
  readonly version?: string;
  readonly outcome?: "success" | "failure" | "unknown";
}

/**
 * Tenant-ISOLATED, append-only experience store. Every read is scoped to a tenant; a caller can never read
 * across tenants (fail-closed: a mismatched scope returns nothing, exactly as the Phase-2A memory scope gate).
 */
export class AgentExperienceStore {
  private readonly entries: AgentExperience[] = [];

  /** Append one experience. tenantScope is mandatory (it is the isolation key). */
  append(input: AgentExperienceInput): AgentExperience {
    const tenantScope = String(input.tenantScope ?? "").trim();
    const agentId = String(input.agentId ?? "").trim();
    if (tenantScope === "") throw new Error("AgentExperienceStore.append: tenantScope is required");
    if (agentId === "") throw new Error("AgentExperienceStore.append: agentId is required");
    if (!OUTCOMES.has(input.outcome)) {
      throw new Error(`AgentExperienceStore.append: outcome must be success, failure or unknown, got ${String(input.outcome)}`);
    }
    const entry: AgentExperience = {
      agentId,
      tenantScope,
      version: String(input.version ?? "v0"),
      input: String(input.input ?? ""),
      ...(input.traceRef !== undefined ? { traceRef: input.traceRef } : {}),
      outcome: input.outcome,
      // Only a finite number is a grade: NaN or Infinity would be counted as graded, and Infinity as passed.
      ...(typeof input.executedScore === "number" && Number.isFinite(input.executedScore) ? { executedScore: input.executedScore } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      at: input.at
    };
    this.entries.push(entry);
    return entry;
  }

  /**
   * Read experiences for a tenant. The scope gate is FAIL-CLOSED: only entries whose tenantScope EQUALS the
   * requested scope are ever returned — a different tenant sees nothing, even with a matching agentId.
   */
  read(tenantScope: string, filter: ExperienceReadFilter = {}): readonly AgentExperience[] {
    const scope = String(tenantScope ?? "").trim();
    if (scope === "") return [];
    return this.entries.filter(
      (e) =>
        e.tenantScope === scope &&
        (filter.agentId === undefined || e.agentId === filter.agentId) &&
        (filter.version === undefined || e.version === filter.version) &&
        (filter.outcome === undefined || e.outcome === filter.outcome)
    );
  }

  /** Count of execution-graded successes / total, for a tenant's agent — the raw signal the gate will compare. */
  successRate(tenantScope: string, agentId: string): { graded: number; passed: number; rate: number } {
    const graded = this.read(tenantScope, { agentId }).filter((e) => typeof e.executedScore === "number");
    const passed = graded.filter((e) => (e.executedScore ?? 0) >= 1).length;
    return { graded: graded.length, passed, rate: graded.length ? passed / graded.length : 0 };
  }

  get size(): number {
    return this.entries.length;
  }

  /** Persist the captured experience (the agent's learning substrate) so it survives a restart — the DURABLE
   *  pillar at the experience level. Append-only snapshot; load restores it exactly. */
  serialize(): string {
    return JSON.stringify({ v: 1, entries: this.entries } satisfies SerializedExperienceStore);
  }

  /** Restore an experience store from a prior `serialize()` — a redeployed agent resumes its history intact. */
  static load(json: string): AgentExperienceStore {
    const parsed = JSON.parse(json) as SerializedExperienceStore;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error("AgentExperienceStore.load: unrecognized or corrupt experience-store payload");
    }
    const store = new AgentExperienceStore();
    for (const e of parsed.entries) {
      if (typeof e?.agentId !== "string" || typeof e.tenantScope !== "string" || e.tenantScope.trim() === "" || !OUTCOMES.has(e.outcome)) {
        throw new Error("AgentExperienceStore.load: unrecognized or corrupt experience-store payload");
      }
      (store.entries as AgentExperience[]).push(e);
    }
    return store;
  }
}

interface SerializedExperienceStore {
  readonly v: 1;
  readonly entries: readonly AgentExperience[];
}
