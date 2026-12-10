import { createHash } from "node:crypto";

import {
  OmegaRuntime,
  type OmegaRuntimeOptions,
  type OmegaRuntimeRunOptions
} from "./runtime.js";
import type { AgentSpec, RunInput, RunOutput } from "./types.js";
import {
  resolveModelTransportRetryPolicy,
  type ModelTransportRetryPolicy
} from "./model-retry.js";

export const OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL =
  "omega-canonical-agent-controller/v1" as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION = 1 as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE = "OmegaRuntime" as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION = "omega-runtime/v1" as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY = "serial-model-turns/v1" as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY =
  "ordered-tool-effects-with-bounded-read-concurrency/v1" as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID =
  "omega-organ-profile/default/v1" as const;
export const OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE = "unbounded" as const;

export type CanonicalResolvedRuntimeValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalResolvedRuntimeValue[]
  | { readonly [key: string]: CanonicalResolvedRuntimeValue };

/**
 * Secret-free runtime facts bound into a controller receipt. Hooks, providers,
 * credentials, and other executable objects are deliberately not representable.
 */
export interface CanonicalResolvedRuntimeManifest {
  readonly organs: readonly {
    readonly id: string;
    readonly config: CanonicalResolvedRuntimeValue;
  }[];
  readonly approval: {
    readonly mode: string;
    readonly riskThreshold: string;
  };
  readonly memory: {
    readonly mode: string;
    readonly durability: string;
  };
  readonly sandbox: {
    readonly kind: string;
  };
  readonly policy: {
    readonly mode: string;
    readonly budgetMode: string;
  };
}

export interface CanonicalAgentControllerIdentity {
  readonly runtime: {
    readonly engine: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE;
    readonly version: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION;
  };
  readonly scheduling: {
    readonly turns: {
      readonly policy: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY;
      readonly maxTurns: number;
    };
    readonly tools: {
      readonly policy: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY;
      readonly defaultConcurrency: number;
      readonly agentConcurrencyOverride: true;
    };
  };
  readonly organProfileId: string;
  readonly budgetMode: string;
  /** Versioned provider transport behavior shared by every controller invocation. */
  readonly transportPolicy: ModelTransportRetryPolicy;
  readonly resolvedRuntime: CanonicalResolvedRuntimeManifest;
}

export interface CanonicalAgentControllerReceipt {
  readonly protocol: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL;
  readonly version: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION;
  readonly identity: CanonicalAgentControllerIdentity;
  readonly fingerprint: string;
}

export interface CanonicalAgentControllerOptions {
  /** Forwarded verbatim to `OmegaRuntime`; executable objects and credentials are never fingerprinted. */
  readonly runtimeOptions?: OmegaRuntimeOptions;
  /** Stable caller-owned identity for the selected cognitive-component composition. */
  readonly organProfileId: string;
  /** Stable caller-owned label for the effective budget posture, such as `unbounded`, `warn`, or `block`. */
  readonly budgetMode: string;
  /** Public retry descriptor for the provider boundary. Defaults to core's shared policy. */
  readonly transportPolicy?: Pick<ModelTransportRetryPolicy, "maxRetries" | "baseDelayMs" | "maxDelayMs" | "totalRetryBudgetMs">;
  /**
   * Selected approval posture when a runtime handler represents a policy rather than a generic callback.
   * Omit only for legacy construction, where `deny`/`require-approval` is inferred from handler presence.
   */
  readonly approvalMode?: string;
  /**
   * Public, resolved facts about the runtime composition. This is copied, sanitized, and checked
   * against observable runtime activation before it can enter the receipt identity.
   */
  readonly resolvedRuntime?: CanonicalResolvedRuntimeManifest;
}

export interface CanonicalAgentController {
  readonly protocol: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL;
  readonly version: typeof OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION;
  readonly runtime: OmegaRuntime;
  readonly receipt: CanonicalAgentControllerReceipt;
  run(agent: AgentSpec, input: RunInput, options?: OmegaRuntimeRunOptions): Promise<RunOutput>;
}

/**
 * The one core construction and invocation seam for direct and managed agent surfaces.
 * Runtime options and per-run hooks retain their existing ownership; only stable controller
 * semantics enter the receipt identity.
 */
export function createCanonicalAgentController(
  options: CanonicalAgentControllerOptions
): CanonicalAgentController {
  const organProfileId = requiredIdentityText(options.organProfileId, "organProfileId");
  const budgetMode = requiredIdentityText(options.budgetMode, "budgetMode");
  const transportPolicy = resolveModelTransportRetryPolicy(options.transportPolicy);
  const ownApprovalMode = ownField(options, "approvalMode"); // the caller's own label only, never Object.prototype's (PPOLL-RUNTIME-OPTS-b)
  const approvalMode = ownApprovalMode === undefined
    ? undefined : requiredIdentityText(ownApprovalMode, "approvalMode");
  const runtime = new OmegaRuntime(options.runtimeOptions);
  const resolvedRuntime = resolveRuntimeManifest(runtime, budgetMode, approvalMode, ownField(options, "resolvedRuntime"));
  const identity = freezeIdentity({
    runtime: {
      engine: OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE,
      version: OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION
    },
    scheduling: {
      turns: {
        policy: OMEGA_CANONICAL_AGENT_CONTROLLER_TURN_POLICY,
        maxTurns: runtime.maxTurns
      },
      tools: {
        policy: OMEGA_CANONICAL_AGENT_CONTROLLER_TOOL_POLICY,
        defaultConcurrency: runtime.toolConcurrency,
        agentConcurrencyOverride: true
      }
    },
    organProfileId,
    budgetMode,
    transportPolicy,
    resolvedRuntime
  });
  const receipt = Object.freeze({
    protocol: OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
    version: OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
    identity,
    fingerprint: stableFingerprint({
      protocol: OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
      version: OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
      identity
    })
  });

  return Object.freeze({
    protocol: OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
    version: OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
    runtime,
    receipt,
    run(agent: AgentSpec, input: RunInput, runOptions?: OmegaRuntimeRunOptions): Promise<RunOutput> {
      return runtime.run(agent, input, runOptions);
    }
  });
}

function requiredIdentityText(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError(`canonical agent controller ${field} must be a non-empty normalized string`);
  }
  return value;
}

function freezeIdentity(identity: CanonicalAgentControllerIdentity): CanonicalAgentControllerIdentity {
  Object.freeze(identity.runtime);
  Object.freeze(identity.scheduling.turns);
  Object.freeze(identity.scheduling.tools);
  Object.freeze(identity.scheduling);
  Object.freeze(identity.transportPolicy);
  freezeResolvedRuntime(identity.resolvedRuntime);
  return Object.freeze(identity);
}

const RUNTIME_ORGANS = [
  "rotDetector",
  "adversarialVerify",
  "dualProcess",
  "embodiment",
  "toolForge",
  "toolForgeEngine",
  "contextManager",
  "curiosity",
  "foraging",
  "pressure",
  "toolSkill"
] as const;

const FORBIDDEN_MANIFEST_KEYS = /^(?:api[_-]?key|access[_-]?token|auth(?:orization)?|credential|secret|password|cookie|headers?|env(?:ironment)?)$/i;

function resolveRuntimeManifest(
  runtime: OmegaRuntime,
  budgetMode: string,
  approvalMode: string | undefined,
  input: CanonicalResolvedRuntimeManifest | undefined
): CanonicalResolvedRuntimeManifest {
  const activeOrgans = RUNTIME_ORGANS.filter((id) => runtime[id] !== undefined).sort();
  const manifest = input === undefined
    ? {
        organs: activeOrgans.map((id) => ({ id, config: { enabled: true } })),
        approval: {
          mode: approvalMode ?? (runtime.approveTool === undefined ? "deny" : "require-approval"),
          riskThreshold: runtime.approvalRiskThreshold
        },
        memory: {
          mode: runtime.memory.constructor.name === "InMemoryMemoryStore" ? "in-memory" : "custom",
          durability: runtime.journal === undefined ? "none" : "journal"
        },
        sandbox: { kind: "runtime-sandbox-factory" },
        policy: {
          mode: runtime.preActionAuthorizer === undefined
            ? runtime.syscallTable === undefined ? "none" : "syscall"
            : runtime.syscallTable === undefined ? "pre-action" : "pre-action+syscall",
          budgetMode
        }
      }
    : sanitizeRuntimeManifest(input);

  const declaredOrgans = manifest.organs.map((organ) => organ.id).sort();
  if (
    declaredOrgans.length !== activeOrgans.length ||
    declaredOrgans.some((id, index) => id !== activeOrgans[index])
  ) {
    throw new TypeError("canonical agent controller resolvedRuntime.organs must exactly match active runtime organs");
  }
  if (manifest.approval.mode !== (approvalMode ?? (runtime.approveTool === undefined ? "deny" : "require-approval"))) {
    throw new TypeError("canonical agent controller resolvedRuntime.approval must match runtime approval posture");
  }
  if (manifest.approval.mode !== "deny" && runtime.approveTool === undefined) {
    throw new TypeError("canonical agent controller non-deny approval posture requires an approval handler");
  }
  if (manifest.approval.riskThreshold !== runtime.approvalRiskThreshold) {
    throw new TypeError("canonical agent controller resolvedRuntime.approval must match runtime approval posture");
  }
  if (manifest.policy.budgetMode !== budgetMode) {
    throw new TypeError("canonical agent controller resolvedRuntime.policy.budgetMode must match budgetMode");
  }

  return freezeResolvedRuntime(manifest);
}

function sanitizeRuntimeManifest(input: CanonicalResolvedRuntimeManifest): CanonicalResolvedRuntimeManifest {
  const value = sanitizeManifestValue(input, "resolvedRuntime");
  if (!isRecord(value)) {
    throw new TypeError("canonical agent controller resolvedRuntime must be a plain object");
  }
  assertManifestKeys(value, ["organs", "approval", "memory", "sandbox", "policy"], "resolvedRuntime");
  if (!Array.isArray(value.organs)) {
    throw new TypeError("canonical agent controller resolvedRuntime.organs must be an array");
  }
  const organs = value.organs.map((entry, index) => {
    if (!isRecord(entry)) throw new TypeError(`canonical agent controller resolvedRuntime.organs[${index}] must be an object`);
    assertManifestKeys(entry, ["id", "config"], `resolvedRuntime.organs[${index}]`);
    return {
      id: manifestText(entry.id as CanonicalResolvedRuntimeValue | undefined, `resolvedRuntime.organs[${index}].id`),
      config: entry.config as CanonicalResolvedRuntimeValue
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
  if (new Set(organs.map((organ) => organ.id)).size !== organs.length) {
    throw new TypeError("canonical agent controller resolvedRuntime.organs must not contain duplicate ids");
  }
  const approval = manifestRecord(value.approval, ["mode", "riskThreshold"], "resolvedRuntime.approval");
  const memory = manifestRecord(value.memory, ["mode", "durability"], "resolvedRuntime.memory");
  const sandbox = manifestRecord(value.sandbox, ["kind"], "resolvedRuntime.sandbox");
  const policy = manifestRecord(value.policy, ["mode", "budgetMode"], "resolvedRuntime.policy");
  return {
    organs,
    approval: {
      mode: manifestText(approval.mode, "resolvedRuntime.approval.mode"),
      riskThreshold: manifestText(approval.riskThreshold, "resolvedRuntime.approval.riskThreshold")
    },
    memory: {
      mode: manifestText(memory.mode, "resolvedRuntime.memory.mode"),
      durability: manifestText(memory.durability, "resolvedRuntime.memory.durability")
    },
    sandbox: { kind: manifestText(sandbox.kind, "resolvedRuntime.sandbox.kind") },
    policy: {
      mode: manifestText(policy.mode, "resolvedRuntime.policy.mode"),
      budgetMode: manifestText(policy.budgetMode, "resolvedRuntime.policy.budgetMode")
    }
  };
}

function sanitizeManifestValue(value: unknown, path: string): CanonicalResolvedRuntimeValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`canonical agent controller ${path} must not contain non-finite numbers`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => sanitizeManifestValue(item, `${path}[${index}]`));
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError(`canonical agent controller ${path} must contain only plain JSON values`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result: Record<string, CanonicalResolvedRuntimeValue> = {};
  for (const key of Object.keys(descriptors).sort()) {
    if (FORBIDDEN_MANIFEST_KEYS.test(key)) {
      throw new TypeError(`canonical agent controller ${path}.${key} is not allowed in a runtime manifest`);
    }
    const descriptor = descriptors[key]!;
    if (!("value" in descriptor)) throw new TypeError(`canonical agent controller ${path}.${key} must not be an accessor`);
    result[key] = sanitizeManifestValue(descriptor.value, `${path}.${key}`);
  }
  return result;
}

function manifestRecord(value: unknown, keys: readonly string[], path: string): Record<string, CanonicalResolvedRuntimeValue> {
  if (!isRecord(value)) throw new TypeError(`canonical agent controller ${path} must be an object`);
  assertManifestKeys(value, keys, path);
  return value as Record<string, CanonicalResolvedRuntimeValue>;
}

function manifestText(value: CanonicalResolvedRuntimeValue | undefined, path: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`canonical agent controller ${path} must be a string`);
  }
  return requiredIdentityText(value, path);
}

function assertManifestKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`canonical agent controller ${path} has unsupported fields`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function freezeResolvedRuntime(manifest: CanonicalResolvedRuntimeManifest): CanonicalResolvedRuntimeManifest {
  for (const organ of manifest.organs) {
    freezeManifestValue(organ.config);
    Object.freeze(organ);
  }
  Object.freeze(manifest.organs);
  Object.freeze(manifest.approval);
  Object.freeze(manifest.memory);
  Object.freeze(manifest.sandbox);
  Object.freeze(manifest.policy);
  return Object.freeze(manifest);
}

function freezeManifestValue(value: CanonicalResolvedRuntimeValue): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) freezeManifestValue(item);
  } else {
    for (const item of Object.values(value)) freezeManifestValue(item);
  }
  Object.freeze(value);
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === undefined) {
    return "undefined";
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`)
    .join(",")}}`;
}
// PPOLL-RUNTIME-OPTS-b: the receipt's approval mode and resolved runtime are the caller's own
// (own-fields.ts `ownField`: the options themselves or their own class or base object), never `Object.prototype`'s, so
// a receipt never reports a polluted mode. Absent, the mode is inferred from the runtime's approver and the manifest
// from its organs, as before. Before, `createOmega` passed no `approvalMode` for an app whose controller set none, and
// this function then took `Object.prototype.approvalMode` (a JSON merge can write it) into the receipt. At the end so
// that no line above it moves (the docs cite this file by line number).
import { ownField } from "./own-fields.js";
