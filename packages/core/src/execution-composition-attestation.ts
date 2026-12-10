import { createHash } from "node:crypto";

import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL,
  OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE,
  OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION,
  OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION,
  type CanonicalAgentController
} from "./canonical-agent-controller.js";
import type {
  AgentSpec,
  JsonValue,
  ModelProvider,
  ToolDefinition
} from "./types.js";

/**
 * Integrity-checked process-local composition observation.
 *
 * The JSON form is an inspectable archive, not authenticated benchmark, release, or
 * execution-completion evidence. Only the exact object issued by this module can be
 * treated as a live observation in the current process.
 */
export const OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL =
  "omega-execution-composition-observation/v1" as const;

export const OMEGA_EXECUTION_COMPOSITION_OBSERVATION_STAGE = "pre-dispatch" as const;

export type OmegaExecutionCompositionBypassKind = "command-plan" | "direct-runtime";

export interface OmegaExecutionCompositionSurface {
  readonly surfaceName: string;
  readonly presentationMode: string;
  readonly transportMode: string;
}

export interface OmegaExecutionCompositionIdentity {
  readonly controller: {
    readonly protocol: string;
    readonly version: number;
    readonly fingerprint: string;
  };
  readonly runtime: {
    readonly engine: string;
    readonly version: string;
    /** Hash of the live runtime constructor implementation, not a package/profile declaration. */
    readonly implementationRevision: string;
  };
  readonly prompt: {
    /** Hash of the exact agent instruction prompt handed to the controller for this dispatch. */
    readonly hash: string;
  };
  readonly tools: {
    readonly count: number;
    /** Hash of public contracts for the exact registry-backed names mounted for this dispatch. */
    readonly inventoryHash: string;
    /**
     * Revision of the mounted execute/projection functions. This binds executable
     * source, but deliberately does not claim to authenticate closed-over state.
     */
    readonly implementationHash: string;
  };
  readonly model: {
    readonly agentModel: string;
    readonly providerId: string;
    readonly providerImplementationRevision: string;
    readonly routeConfigHash: string;
  };
  readonly approval: {
    readonly mode: string;
    readonly riskThreshold: string;
  };
  readonly memory: {
    readonly mode: string;
    readonly durability: string;
    /** Surface-owned memory and journal bindings outside OmegaRuntime itself. */
    readonly contextHash: string;
  };
  readonly society: {
    readonly delegateToolMounted: boolean;
    readonly declarationHash: string;
  };
  readonly sandbox: {
    readonly kind: string;
    readonly factoryImplementationRevision: string;
    readonly identityHash: string;
  };
  readonly rsi: {
    readonly enabled: boolean;
    readonly stateHash: string;
  };
}

export interface CanonicalOmegaExecutionCompositionAttestation {
  readonly protocol: typeof OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL;
  readonly evidenceClass: "execution-composition";
  readonly canonicality: "canonical";
  readonly executionId: string;
  readonly observedAtStage: typeof OMEGA_EXECUTION_COMPOSITION_OBSERVATION_STAGE;
  readonly composition: OmegaExecutionCompositionIdentity;
  readonly compositionFingerprint: string;
  readonly surface: OmegaExecutionCompositionSurface;
  readonly attestationFingerprint: string;
}

export interface NonCanonicalOmegaExecutionCompositionAttestation {
  readonly protocol: typeof OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL;
  readonly evidenceClass: "execution-composition";
  readonly canonicality: "non-canonical";
  readonly executionId: string;
  readonly observedAtStage: typeof OMEGA_EXECUTION_COMPOSITION_OBSERVATION_STAGE;
  readonly bypass: {
    readonly kind: OmegaExecutionCompositionBypassKind;
    readonly reason: string;
  };
  readonly surface: OmegaExecutionCompositionSurface;
  readonly attestationFingerprint: string;
}

export type OmegaExecutionCompositionAttestation =
  | CanonicalOmegaExecutionCompositionAttestation
  | NonCanonicalOmegaExecutionCompositionAttestation;

export interface CreateCanonicalOmegaExecutionCompositionAttestationInput {
  /** The live controller instance that will execute this dispatch. */
  readonly controller: CanonicalAgentController;
  /** The exact agent spec supplied to `controller.run`. */
  readonly agent: AgentSpec;
  /** Explicit exact tool names mounted for this dispatch. Empty means no tools. */
  readonly mountedToolNames: readonly string[];
  readonly executionId: string;
  readonly surface: OmegaExecutionCompositionSurface;
  /** Secret-free effective route/config facts observed by the surface. */
  readonly modelRoute: JsonValue;
  /** Secret-free external memory/session/journal bindings observed by the surface. */
  readonly memoryContext: JsonValue;
  /** Secret-free society routing/delegation state observed by the surface. */
  readonly societyDeclaration: JsonValue;
  /** Secret-free sandbox binding identity observed by the surface. */
  readonly sandboxIdentity: JsonValue;
  /** Self-improvement is external to OmegaRuntime, so the surface supplies its actual live state. */
  readonly rsi: {
    readonly enabled: boolean;
    readonly state: JsonValue;
  };
}

export interface CreateNonCanonicalOmegaExecutionCompositionAttestationInput {
  readonly executionId: string;
  readonly surface: OmegaExecutionCompositionSurface;
  readonly bypass: {
    readonly kind: OmegaExecutionCompositionBypassKind;
    readonly reason: string;
  };
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const FORBIDDEN_OBSERVED_KEY =
  /^(?:api[_-]?key|access[_-]?token|auth(?:orization)?|credential|secret|password|cookie|headers?|env(?:ironment)?)$/i;
const LIVE_EXECUTION_COMPOSITION_OBSERVATIONS = new WeakSet<object>();

/**
 * Seal the effective composition from the concrete controller, runtime registry, provider, agent,
 * and surface bindings that will be used for this dispatch.
 */
export function createCanonicalOmegaExecutionCompositionAttestation(
  input: CreateCanonicalOmegaExecutionCompositionAttestationInput
): CanonicalOmegaExecutionCompositionAttestation {
  const executionId = identityText(input.executionId, "executionId");
  const surface = normalizeSurface(input.surface);
  const receipt = input.controller.receipt;
  assertLiveCanonicalController(input.controller);

  const mountedToolNames = normalizeNameSet(input.mountedToolNames, "mountedToolNames");
  const declaredToolNames = normalizeNameSet(input.agent.tools ?? [], "agent.tools");
  if (!sameStrings(mountedToolNames, declaredToolNames)) {
    throw new TypeError(
      "execution composition mountedToolNames must exactly match the agent tool inventory"
    );
  }
  const mountedTools = mountedToolNames.map((name) => {
    const tool = input.controller.runtime.tools.get(name);
    if (tool === undefined) {
      throw new TypeError(`execution composition tool '${name}' is not mounted in the live runtime`);
    }
    return tool;
  });

  const provider = input.controller.runtime.providers.get(input.agent.model);
  const selectedSkills = input.controller.runtime.skills.list(input.agent.skills);
  const composition: OmegaExecutionCompositionIdentity = {
    controller: {
      protocol: receipt.protocol,
      version: receipt.version,
      fingerprint: requireSha256(receipt.fingerprint, "controller receipt fingerprint")
    },
    runtime: {
      engine: receipt.identity.runtime.engine,
      version: receipt.identity.runtime.version,
      implementationRevision: implementationRevision(
        input.controller.runtime.constructor,
        "runtime"
      )
    },
    prompt: {
      hash: hashObservedValue({
        instructions: input.agent.instructions,
        ...(selectedSkills.length > 0
          ? {
              skills: selectedSkills.map((skill) => ({
                name: skill.name,
                version: skill.version,
                instructions: skill.instructions ?? ""
              }))
            }
          : {})
      })
    },
    tools: {
      count: mountedTools.length,
      inventoryHash: hashObservedValue(
        mountedTools.map(publicToolContract).sort((left, right) =>
          compareStrings(left.name, right.name)
        )
      ),
      implementationHash: hashObservedValue(
        mountedTools
          .map(toolImplementationContract)
          .sort((left, right) => compareStrings(left.name, right.name))
      )
    },
    model: {
      agentModel: identityText(input.agent.model, "agent.model"),
      providerId: identityText(provider.id, "provider.id"),
      providerImplementationRevision: providerRevision(provider),
      routeConfigHash: hashObservedValue({
        provider: {
          id: provider.id,
          supports: [...provider.supports].sort(compareStrings),
          honorsMaxOutputTokens: provider.honorsMaxOutputTokens === true,
          hardBudget: provider.hardBudget !== undefined,
          billing: provider.billing ?? "unspecified"
        },
        route: sanitizeObservedValue(input.modelRoute, "modelRoute")
      })
    },
    approval: {
      mode: receipt.identity.resolvedRuntime.approval.mode,
      riskThreshold: receipt.identity.resolvedRuntime.approval.riskThreshold
    },
    memory: {
      mode: receipt.identity.resolvedRuntime.memory.mode,
      durability: receipt.identity.resolvedRuntime.memory.durability,
      contextHash: hashObservedValue(sanitizeObservedValue(input.memoryContext, "memoryContext"))
    },
    society: {
      delegateToolMounted: mountedToolNames.includes("delegate_to_society"),
      declarationHash: hashObservedValue(
        sanitizeObservedValue(input.societyDeclaration, "societyDeclaration")
      )
    },
    sandbox: {
      kind: receipt.identity.resolvedRuntime.sandbox.kind,
      factoryImplementationRevision: implementationRevision(
        input.controller.runtime.sandboxFactory,
        "sandbox factory"
      ),
      identityHash: hashObservedValue(
        sanitizeObservedValue(input.sandboxIdentity, "sandboxIdentity")
      )
    },
    rsi: {
      enabled: input.rsi.enabled,
      stateHash: hashObservedValue({
        enabled: input.rsi.enabled,
        state: sanitizeObservedValue(input.rsi.state, "rsi.state")
      })
    }
  };
  const compositionFingerprint = fingerprintComposition(composition);
  const body = {
    protocol: OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL,
    evidenceClass: "execution-composition" as const,
    canonicality: "canonical" as const,
    executionId,
    observedAtStage: OMEGA_EXECUTION_COMPOSITION_OBSERVATION_STAGE,
    composition,
    compositionFingerprint,
    surface
  };
  return registerLiveObservation(deepFreeze({
    ...body,
    attestationFingerprint: hashObservedValue(body)
  }));
}

/** Seal a bypass label. A non-canonical attestation has no composition fingerprint by design. */
export function createNonCanonicalOmegaExecutionCompositionAttestation(
  input: CreateNonCanonicalOmegaExecutionCompositionAttestationInput
): NonCanonicalOmegaExecutionCompositionAttestation {
  const body = {
    protocol: OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL,
    evidenceClass: "execution-composition" as const,
    canonicality: "non-canonical" as const,
    executionId: identityText(input.executionId, "executionId"),
    observedAtStage: OMEGA_EXECUTION_COMPOSITION_OBSERVATION_STAGE,
    bypass: {
      kind: input.bypass.kind,
      reason: identityText(input.bypass.reason, "bypass.reason")
    },
    surface: normalizeSurface(input.surface)
  };
  if (body.bypass.kind !== "command-plan" && body.bypass.kind !== "direct-runtime") {
    throw new TypeError("execution composition bypass kind must be command-plan or direct-runtime");
  }
  return registerLiveObservation(deepFreeze({
    ...body,
    attestationFingerprint: hashObservedValue(body)
  }));
}

/**
 * Validate archive shape and deterministic integrity only.
 *
 * This does not establish provenance. Use
 * {@link assertLiveOmegaExecutionCompositionAttestation} before a process-local
 * parity decision.
 */
export function assertOmegaExecutionCompositionAttestation(
  value: OmegaExecutionCompositionAttestation
): OmegaExecutionCompositionAttestation {
  assertPlainObject(value, "attestation");
  if (value.protocol !== OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL) {
    throw new TypeError("unsupported execution composition attestation protocol");
  }
  if (value.evidenceClass !== "execution-composition") {
    throw new TypeError("execution composition attestation has the wrong evidence class");
  }
  if (value.observedAtStage !== OMEGA_EXECUTION_COMPOSITION_OBSERVATION_STAGE) {
    throw new TypeError("execution composition attestation has an unsupported observation stage");
  }
  identityText(value.executionId, "executionId");
  normalizeSurface(value.surface);

  if (value.canonicality === "canonical") {
    assertExactKeys(value, [
      "protocol",
      "evidenceClass",
      "canonicality",
      "executionId",
      "observedAtStage",
      "composition",
      "compositionFingerprint",
      "surface",
      "attestationFingerprint"
    ]);
    assertCompositionIdentity(value.composition);
    requireSha256(value.compositionFingerprint, "compositionFingerprint");
    requireSha256(value.attestationFingerprint, "attestationFingerprint");
    const expectedComposition = fingerprintComposition(value.composition);
    if (value.compositionFingerprint !== expectedComposition) {
      throw new TypeError("execution composition fingerprint mismatch");
    }
    const { attestationFingerprint, ...body } = value;
    if (attestationFingerprint !== hashObservedValue(body)) {
      throw new TypeError("execution composition attestation fingerprint mismatch");
    }
    return value;
  }

  if (value.canonicality !== "non-canonical") {
    throw new TypeError("execution composition canonicality must be canonical or non-canonical");
  }
  assertExactKeys(value, [
    "protocol",
    "evidenceClass",
    "canonicality",
    "executionId",
    "observedAtStage",
    "bypass",
    "surface",
    "attestationFingerprint"
  ]);
  assertExactKeys(value.bypass, ["kind", "reason"]);
  if (value.bypass.kind !== "command-plan" && value.bypass.kind !== "direct-runtime") {
    throw new TypeError("execution composition bypass kind must be command-plan or direct-runtime");
  }
  identityText(value.bypass.reason, "bypass.reason");
  requireSha256(value.attestationFingerprint, "attestationFingerprint");
  const { attestationFingerprint, ...body } = value;
  if (attestationFingerprint !== hashObservedValue(body)) {
    throw new TypeError("execution composition attestation fingerprint mismatch");
  }
  return value;
}

/** True only for the exact deeply frozen object issued by this module in this process. */
export function isLiveOmegaExecutionCompositionAttestation(
  value: unknown
): value is OmegaExecutionCompositionAttestation {
  return (
    value !== null &&
    typeof value === "object" &&
    LIVE_EXECUTION_COMPOSITION_OBSERVATIONS.has(value)
  );
}

/**
 * Validate integrity and process-local issuance. Parsed JSON, cloned objects, and
 * caller-reconstructed hashes fail closed.
 */
export function assertLiveOmegaExecutionCompositionAttestation(
  value: OmegaExecutionCompositionAttestation
): OmegaExecutionCompositionAttestation {
  const validated = assertOmegaExecutionCompositionAttestation(value);
  if (!isLiveOmegaExecutionCompositionAttestation(validated)) {
    throw new TypeError(
      "execution composition archive is not a live process-issued observation"
    );
  }
  return validated;
}

export function omegaExecutionCompositionAttestationToJson(
  attestation: OmegaExecutionCompositionAttestation
): string {
  return canonicalJson(assertOmegaExecutionCompositionAttestation(attestation));
}

export function parseOmegaExecutionCompositionAttestationJson(
  json: string
): OmegaExecutionCompositionAttestation {
  if (typeof json !== "string" || json.length === 0) {
    throw new TypeError("execution composition attestation JSON must be non-empty");
  }
  return assertOmegaExecutionCompositionAttestation(
    JSON.parse(json) as OmegaExecutionCompositionAttestation
  );
}

function assertLiveCanonicalController(controller: CanonicalAgentController): void {
  if (
    controller.protocol !== OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL ||
    controller.version !== OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION ||
    controller.receipt.protocol !== controller.protocol ||
    controller.receipt.version !== controller.version ||
    controller.runtime === undefined
  ) {
    throw new TypeError("execution composition requires a live canonical agent controller");
  }
  const expected = hashObservedValue({
    protocol: controller.receipt.protocol,
    version: controller.receipt.version,
    identity: controller.receipt.identity
  });
  if (controller.receipt.fingerprint !== expected) {
    throw new TypeError("canonical controller receipt fingerprint mismatch");
  }
}

function fingerprintComposition(composition: OmegaExecutionCompositionIdentity): string {
  return hashObservedValue({
    protocol: OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL,
    composition
  });
}

function assertCompositionIdentity(
  value: unknown
): asserts value is OmegaExecutionCompositionIdentity {
  assertExactKeys(value, [
    "controller",
    "runtime",
    "prompt",
    "tools",
    "model",
    "approval",
    "memory",
    "society",
    "sandbox",
    "rsi"
  ]);
  const composition = value as OmegaExecutionCompositionIdentity;

  assertExactKeys(composition.controller, ["protocol", "version", "fingerprint"]);
  if (
    composition.controller.protocol !== OMEGA_CANONICAL_AGENT_CONTROLLER_PROTOCOL ||
    composition.controller.version !== OMEGA_CANONICAL_AGENT_CONTROLLER_VERSION
  ) {
    throw new TypeError("execution composition controller identity is not canonical");
  }
  requireSha256(composition.controller.fingerprint, "composition.controller.fingerprint");

  assertExactKeys(composition.runtime, [
    "engine",
    "version",
    "implementationRevision"
  ]);
  if (
    composition.runtime.engine !== OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_ENGINE ||
    composition.runtime.version !== OMEGA_CANONICAL_AGENT_CONTROLLER_RUNTIME_VERSION
  ) {
    throw new TypeError("execution composition runtime identity is not canonical");
  }
  requireSha256(
    composition.runtime.implementationRevision,
    "composition.runtime.implementationRevision"
  );

  assertExactKeys(composition.prompt, ["hash"]);
  requireSha256(composition.prompt.hash, "composition.prompt.hash");

  assertExactKeys(composition.tools, [
    "count",
    "inventoryHash",
    "implementationHash"
  ]);
  if (!Number.isSafeInteger(composition.tools.count) || composition.tools.count < 0) {
    throw new TypeError("execution composition tools.count must be a non-negative safe integer");
  }
  requireSha256(composition.tools.inventoryHash, "composition.tools.inventoryHash");
  requireSha256(
    composition.tools.implementationHash,
    "composition.tools.implementationHash"
  );

  assertExactKeys(composition.model, [
    "agentModel",
    "providerId",
    "providerImplementationRevision",
    "routeConfigHash"
  ]);
  identityText(composition.model.agentModel, "composition.model.agentModel");
  identityText(composition.model.providerId, "composition.model.providerId");
  requireSha256(
    composition.model.providerImplementationRevision,
    "composition.model.providerImplementationRevision"
  );
  requireSha256(composition.model.routeConfigHash, "composition.model.routeConfigHash");

  assertExactKeys(composition.approval, ["mode", "riskThreshold"]);
  identityText(composition.approval.mode, "composition.approval.mode");
  identityText(composition.approval.riskThreshold, "composition.approval.riskThreshold");

  assertExactKeys(composition.memory, ["mode", "durability", "contextHash"]);
  identityText(composition.memory.mode, "composition.memory.mode");
  identityText(composition.memory.durability, "composition.memory.durability");
  requireSha256(composition.memory.contextHash, "composition.memory.contextHash");

  assertExactKeys(composition.society, [
    "delegateToolMounted",
    "declarationHash"
  ]);
  if (typeof composition.society.delegateToolMounted !== "boolean") {
    throw new TypeError("execution composition society.delegateToolMounted must be boolean");
  }
  requireSha256(
    composition.society.declarationHash,
    "composition.society.declarationHash"
  );

  assertExactKeys(composition.sandbox, [
    "kind",
    "factoryImplementationRevision",
    "identityHash"
  ]);
  identityText(composition.sandbox.kind, "composition.sandbox.kind");
  requireSha256(
    composition.sandbox.factoryImplementationRevision,
    "composition.sandbox.factoryImplementationRevision"
  );
  requireSha256(composition.sandbox.identityHash, "composition.sandbox.identityHash");

  assertExactKeys(composition.rsi, ["enabled", "stateHash"]);
  if (typeof composition.rsi.enabled !== "boolean") {
    throw new TypeError("execution composition rsi.enabled must be boolean");
  }
  requireSha256(composition.rsi.stateHash, "composition.rsi.stateHash");
}

function publicToolContract(tool: ToolDefinition): {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly annotations?: unknown;
} {
  return {
    name: identityText(tool.name, "tool.name"),
    description: tool.description,
    inputSchema: sanitizeObservedValue(tool.inputSchema, `tool.${tool.name}.inputSchema`),
    ...(tool.annotations !== undefined
      ? { annotations: sanitizeObservedValue(tool.annotations, `tool.${tool.name}.annotations`) }
      : {})
  };
}

function toolImplementationContract(tool: ToolDefinition): {
  readonly name: string;
  readonly executeRevision: string;
  readonly resultProjectionRevision: string | null;
} {
  return {
    name: identityText(tool.name, "tool.name"),
    executeRevision: implementationRevision(
      tool.execute,
      `tool.${tool.name}.execute`
    ),
    resultProjectionRevision:
      tool.projectResultForModel === undefined
        ? null
        : implementationRevision(
            tool.projectResultForModel,
            `tool.${tool.name}.projectResultForModel`
          )
  };
}

function providerRevision(provider: ModelProvider): string {
  return hashObservedValue({
    constructorName:
      typeof provider.constructor === "function" && provider.constructor.name.length > 0
        ? provider.constructor.name
        : "anonymous",
    generate: implementationText(provider.generate, "provider.generate"),
    stream: provider.stream === undefined
      ? null
      : implementationText(provider.stream, "provider.stream")
  });
}

function implementationRevision(value: unknown, label: string): string {
  return hashObservedValue({ implementation: implementationText(value, label) });
}

function implementationText(value: unknown, label: string): string {
  if (typeof value !== "function") {
    throw new TypeError(`execution composition ${label} implementation is unavailable`);
  }
  const source = Function.prototype.toString.call(value);
  if (source.length === 0 || /\{\s*\[native code\]\s*\}/u.test(source)) {
    throw new TypeError(`execution composition ${label} implementation is not attestable`);
  }
  return source;
}

function normalizeSurface(surface: OmegaExecutionCompositionSurface): OmegaExecutionCompositionSurface {
  assertExactKeys(surface, ["surfaceName", "presentationMode", "transportMode"]);
  return {
    surfaceName: identityText(surface.surfaceName, "surface.surfaceName"),
    presentationMode: identityText(surface.presentationMode, "surface.presentationMode"),
    transportMode: identityText(surface.transportMode, "surface.transportMode")
  };
}

function normalizeNameSet(values: readonly string[], field: string): string[] {
  if (!Array.isArray(values)) {
    throw new TypeError(`execution composition ${field} must be an array`);
  }
  const normalized = [...new Set(values.map((value) => identityText(value, field)))].sort(compareStrings);
  if (normalized.length !== values.length) {
    throw new TypeError(`execution composition ${field} must not contain duplicate names`);
  }
  return normalized;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function identityText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError(`execution composition ${field} must be a normalized non-empty string`);
  }
  return value;
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    throw new TypeError(`execution composition ${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function hashObservedValue(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeCanonicalValue(value, "$", new WeakSet<object>()));
}

function sanitizeObservedValue(value: unknown, path: string): unknown {
  const normalized = normalizeCanonicalValue(value, path, new WeakSet<object>());
  assertSecretFree(normalized, path);
  return normalized;
}

function normalizeCanonicalValue(
  value: unknown,
  path: string,
  ancestors: WeakSet<object>
): null | boolean | number | string | readonly unknown[] | { readonly [key: string]: unknown } {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`execution composition rejects non-finite number at ${path}`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`execution composition rejects ${typeof value} at ${path}`);
  }
  if (ancestors.has(value)) {
    throw new TypeError(`execution composition rejects cyclic value at ${path}`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) =>
        normalizeCanonicalValue(item, `${path}[${index}]`, ancestors)
      );
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`execution composition rejects non-plain object at ${path}`);
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      result[key] = normalizeCanonicalValue(
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
        ancestors
      );
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function assertSecretFree(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSecretFree(item, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_OBSERVED_KEY.test(key)) {
      throw new TypeError(`execution composition rejects secret-bearing key ${path}.${key}`);
    }
    assertSecretFree(child, `${path}.${key}`);
  }
}

function assertExactKeys(value: unknown, expected: readonly string[]): void {
  assertPlainObject(value, "record");
  const actual = Object.keys(value).sort(compareStrings);
  const wanted = [...expected].sort(compareStrings);
  if (!sameStrings(actual, wanted)) {
    throw new TypeError(
      `execution composition fields must be exactly ${wanted.join(", ")}; received ${actual.join(", ")}`
    );
  }
}

function assertPlainObject(
  value: unknown,
  field: string
): asserts value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError(`execution composition ${field} must be a plain object`);
  }
}

function registerLiveObservation<T extends OmegaExecutionCompositionAttestation>(
  value: T
): T {
  LIVE_EXECUTION_COMPOSITION_OBSERVATIONS.add(value);
  return value;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child, seen);
  }
  return Object.freeze(value);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
