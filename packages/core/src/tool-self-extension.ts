/**
 * `omega-tool-self-extension/v0` — the CLOSED self-extension loop.
 *
 * Human engineers, when they hit a capability the toolbox does not cover, do not file a ticket and
 * wait: they WRITE a tool, run it in a scratch sandbox to see it work, get it reviewed/signed, and
 * then use it. Static agent frameworks cannot. This module is the governed orchestration that closes
 * that loop for an agent: given a capability gap, it
 *
 *   1. FORGES a tool proposal  (`proposeToolForGap` — the real {@link ./tool-forge.js} codegen port),
 *   2. SANDBOX-VALIDATES the generated implementation (an INJECTED validator over the real
 *      {@link ./sandbox.js} `Sandbox` contract — core runs no code itself),
 *   3. VERIFIES the signed skill-artifact (`verifyOmegaSkillArtifact` — the real
 *      {@link ./skill-artifact.js} fail-closed supply chain: manifest + signature + scan), and
 *   4. ONLY when BOTH the sandbox AND the signature pass, REGISTERS a real callable
 *      {@link ./tools.js} `ToolDefinition` into the LIVE registry — so it is callable THAT turn —
 *      and returns a receipt with `applied:true` plus a REVERSIBLE rollback (unregister).
 *
 * ## Fail-closed governance invariants
 *
 * - `applied` is `true` IFF the tool was actually registered. A sandbox failure, a signature
 *   failure, a missing manifest, or a failed install scan all yield `applied:false` and NO
 *   registration (fail-closed — an unproven tool is never callable).
 * - The gate is an AND: sandbox-pass AND artifact-verify. Either side failing blocks. The order is
 *   sandbox-first (cheaper, catches broken codegen) then signature (provenance/manifest/scan).
 * - The registration is REVERSIBLE: a successful receipt carries `rollback()` that unregisters the
 *   tool, making it uncallable again. Reversibility requires a registry that supports `unregister`
 *   (see {@link createReversibleToolRegistry}); against a registry without it the receipt reports
 *   `reversible:false` honestly rather than pretending.
 * - Default-OFF + deterministic: nothing in the existing runtime constructs this loop, and identical
 *   injected ports + inputs produce an identical receipt (no Math.random / Date.now / I/O in core —
 *   all codegen, sandbox execution, and crypto are INJECTED).
 *
 * ## What is COMPOSED (not reimplemented)
 *
 * - `proposeToolForGap` / `ToolSynthesisProposal` from `tool-forge.ts` (the forge).
 * - The `Sandbox` contract from `sandbox.ts` (the injected validator runs over a real `Sandbox`).
 * - `verifyOmegaSkillArtifact` + `OmegaSkillArtifact` from `skill-artifact.ts` (the supply chain).
 * - `ToolRegistry` / `ToolDefinition` from `tools.ts` (the live, callable registry).
 */

import { proposeToolForGap } from "./tool-forge.js";
import type {
  ToolCapabilityGap,
  ToolForgeCodegenPort,
  ToolSynthesisProposal
} from "./tool-forge.js";
import { verifyOmegaSkillArtifact } from "./skill-artifact.js";
import type { OmegaSkillArtifact, OmegaSkillVerificationOptions } from "./skill-artifact.js";
import { ToolRegistry } from "./tools.js";
import type {
  JsonObject,
  Sandbox,
  ToolDefinition,
  ToolExecutionContext,
  ToolName,
  ToolResult
} from "./types.js";

export const OMEGA_TOOL_SELF_EXTENSION_PROTOCOL = "omega-tool-self-extension/v0" as const;

// ---------------------------------------------------------------------------
// Registry seam (reversible registration)
// ---------------------------------------------------------------------------

/**
 * The minimal registry surface the closed loop needs: register a callable tool, look it up, and
 * unregister it for rollback. {@link ToolRegistry} and {@link ReversibleToolRegistry} both provide
 * these methods, along with `execute`. A custom registry without `unregister` can register tools,
 * but its receipt reports `reversible:false`.
 * A custom registry with `unregister` should return `true` only when it removed the tool.
 */
export interface SelfExtensionToolRegistry {
  register(tool: ToolDefinition): unknown;
  get(name: ToolName): ToolDefinition | undefined;
  /** Optional: remove a previously-registered tool, making it uncallable. Absent ⇒ not reversible. */
  unregister?(name: ToolName): boolean;
  /** Optional: execute a registered tool (the real `ToolRegistry` provides this — used in proof). */
  execute?(name: ToolName, input: JsonObject, context: ToolExecutionContext): Promise<ToolResult>;
}

/**
 * The toolkit's reversible registry wraps a {@link ToolRegistry} to register, find, list, and
 * execute tools. Forged tools registered through this wrapper can be removed on rollback,
 * restoring the pre-registration state.
 *
 * The wrapper owns its base registry and tracks its tools in registration order. Its `unregister`
 * rebuilds the base registry from surviving tools. A subsequent `get` for the removed tool returns
 * `undefined`; `execute` returns the registry's `Unknown tool` failure.
 */
export class ReversibleToolRegistry implements SelfExtensionToolRegistry {
  private base: ToolRegistry;
  /** Tools currently registered through this wrapper, in registration order (for faithful rebuilds). */
  private readonly live = new Map<ToolName, ToolDefinition>();

  constructor(seed: readonly ToolDefinition[] = []) {
    this.base = new ToolRegistry();
    for (const tool of seed) {
      this.base.register(tool);
      this.live.set(tool.name, tool);
    }
  }

  register(tool: ToolDefinition): this {
    // Delegate to the real registry (which throws on duplicate — we preserve that invariant).
    this.base.register(tool);
    this.live.set(tool.name, tool);
    return this;
  }

  get(name: ToolName): ToolDefinition | undefined {
    return this.base.get(name);
  }

  list(names?: readonly ToolName[]): ToolDefinition[] {
    return this.base.list(names);
  }

  schemas(names?: readonly ToolName[]): ReturnType<ToolRegistry["schemas"]> {
    return this.base.schemas(names);
  }

  execute(name: ToolName, input: JsonObject, context: ToolExecutionContext): Promise<ToolResult> {
    return this.base.execute(name, input, context);
  }

  /**
   * Remove `name` from the live registry. Returns true iff it was registered. Rebuilds the base
   * registry from the surviving tools so the removed tool is genuinely gone (uncallable).
   */
  unregister(name: ToolName): boolean {
    if (!this.live.has(name)) {
      return false;
    }
    this.live.delete(name);
    const survivors = [...this.live.values()];
    const rebuilt = new ToolRegistry();
    for (const tool of survivors) {
      rebuilt.register(tool);
    }
    this.base = rebuilt;
    return true;
  }
}

/** Convenience factory mirroring the house `create*` style. */
export function createReversibleToolRegistry(seed: readonly ToolDefinition[] = []): ReversibleToolRegistry {
  return new ReversibleToolRegistry(seed);
}

// ---------------------------------------------------------------------------
// Injected ports
// ---------------------------------------------------------------------------

/** The outcome of running the forged implementation in a sandbox. Fail-closed: `ok:false` blocks. */
export interface SandboxValidationResult {
  readonly ok: boolean;
  /** Present iff `!ok`: why the sandbox rejected the forged tool (shown in the receipt + audit). */
  readonly reason?: string;
  /** Optional structured detail (exit code, captured stdout/stderr summary) for audit. */
  readonly detail?: JsonObject;
}

/**
 * The INJECTED sandbox validator. Core runs NO generated code; a caller plugs a validator that
 * materializes the proposal's `implementationRef` and exercises it inside the supplied real
 * {@link Sandbox} (e.g. write the synthesized module, run its self-test, assert exit 0). Must be
 * deterministic for identical inputs (required for receipt parity). The {@link Sandbox} is passed
 * INJECTED (never constructed here) so there is no real spawn/network in core.
 */
export type SandboxToolValidator = (
  proposal: ToolSynthesisProposal,
  sandbox: Sandbox
) => SandboxValidationResult | Promise<SandboxValidationResult>;

/**
 * The INJECTED factory that turns a PROVEN proposal (sandbox-passed + signature-verified) into a
 * real callable {@link ToolDefinition}. The forge deliberately keeps the implementation OUTSIDE the
 * proposal (only an opaque `implementationRef`); this port is where the validated code becomes a
 * callable function. It is invoked ONLY after both gates pass, so it never materializes unproven
 * code. Returning a tool whose `name` differs from `proposal.proposedName` is allowed (the receipt
 * records the registered name).
 */
export type ProvenToolFactory = (
  proposal: ToolSynthesisProposal,
  artifact: OmegaSkillArtifact
) => ToolDefinition;

// ---------------------------------------------------------------------------
// Options + receipt
// ---------------------------------------------------------------------------

export interface ExtendToolsetForGapOptions {
  /** The live registry the proven tool is registered into. Required (the loop must register somewhere). */
  readonly registry: SelfExtensionToolRegistry;
  /** The real {@link Sandbox} the injected validator runs the forged code inside (INJECTED — never built here). */
  readonly sandbox: Sandbox;
  /** Runs the forged implementation in the sandbox. INJECTED (no real spawn in core). */
  readonly validateInSandbox: SandboxToolValidator;
  /**
   * The signed skill-artifact binding the forged tool to a permission manifest + provenance. Verified
   * fail-closed via `verifyOmegaSkillArtifact`. A missing/unsigned/tampered artifact BLOCKS.
   */
  readonly artifact: OmegaSkillArtifact;
  /** Skill-artifact verification options (INJECTED `verifySignature` / `scan`; `requireSignature` default true). */
  readonly verification?: OmegaSkillVerificationOptions;
  /** Builds the callable tool from the proven proposal. INJECTED (the actual code lives outside core). */
  readonly toolFactory: ProvenToolFactory;
  /** Optional codegen port forwarded to {@link proposeToolForGap}. Default: the forge's deterministic stub. */
  readonly codegenPort?: ToolForgeCodegenPort;
  /** Optional metadata attached to the synthesis proposal + receipt. */
  readonly metadata?: JsonObject;
}

/** Which gate blocked, when the loop did not apply. */
export type SelfExtensionBlockedGate = "sandbox" | "signature" | "registration";

/**
 * The receipt of one closed self-extension attempt. `applied` is `true` IFF a callable tool was
 * registered into the live registry. On block, `applied:false`, `registeredName` absent, `blockedGate`
 * + `blockedReason` set. On apply, `rollback()` unregisters the tool (reversibility depends on the
 * registry supporting `unregister`; `reversible` reports the truth).
 */
export interface ToolSelfExtensionReceipt {
  readonly protocol: typeof OMEGA_TOOL_SELF_EXTENSION_PROTOCOL;
  /** True IFF the proven tool was registered + is callable. */
  readonly applied: boolean;
  /** The gap this attempt addressed. */
  readonly gap: ToolCapabilityGap;
  /** The synthesis proposal the forge produced (always present — forging is the first step). */
  readonly proposal: ToolSynthesisProposal;
  /** The sandbox validation outcome (present once the sandbox gate has run). */
  readonly sandboxResult?: SandboxValidationResult;
  /** True iff the skill-artifact verified (present once the signature gate has run). */
  readonly signatureVerified?: boolean;
  /** The registered tool name (present IFF `applied`). */
  readonly registeredName?: ToolName;
  /** True iff the registration can be reversed (the registry supports `unregister`). */
  readonly reversible?: boolean;
  /**
   * Unregister the tool, restoring the pre-registration state. Present IFF `applied`. Idempotent:
   * returns true on the first call that actually removes the tool, false thereafter. A no-op
   * (returns false) when the registry cannot unregister — see `reversible`.
   */
  readonly rollback?: () => boolean;
  /** Present IFF blocked: which AND-gate failed. */
  readonly blockedGate?: SelfExtensionBlockedGate;
  /** Present IFF blocked: the fail-closed reason (shown in the deny + audit). */
  readonly blockedReason?: string;
  /** Optional forwarded metadata. */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// The closed loop
// ---------------------------------------------------------------------------

/**
 * Run the closed self-extension loop for a capability gap. See the module header for the full
 * contract. Fail-closed: registers (and returns `applied:true`) ONLY when the forged tool passes
 * BOTH the injected sandbox validator AND skill-artifact verification.
 *
 * Deterministic for identical injected ports + inputs. Performs NO real code execution, crypto, or
 * network itself — every such concern is an injected port.
 *
 * @param gap - The capability the agent could not find a tool for.
 * @param options - Injected registry, sandbox + validator, signed artifact + verification, tool factory.
 * @returns A {@link ToolSelfExtensionReceipt}. `applied:true` ⇒ the tool is registered + callable.
 */
export async function extendToolsetForGap(
  gap: ToolCapabilityGap,
  options: ExtendToolsetForGapOptions
): Promise<ToolSelfExtensionReceipt> {
  const {
    registry,
    sandbox,
    validateInSandbox,
    artifact,
    verification,
    toolFactory,
    codegenPort,
    metadata
  } = options;

  // 1. FORGE — produce the governed synthesis proposal (status:"proposed", verified:false, applied:false).
  const proposal = proposeToolForGap(gap, {
    ...(codegenPort !== undefined ? { codegenPort } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });

  const base = {
    protocol: OMEGA_TOOL_SELF_EXTENSION_PROTOCOL,
    gap,
    proposal,
    ...(metadata !== undefined ? { metadata } : {})
  } as const;

  // 2. SANDBOX-VALIDATE — run the forged implementation in the INJECTED sandbox. Fail-closed.
  const sandboxResult = await validateInSandbox(proposal, sandbox);
  if (!sandboxResult.ok) {
    return {
      ...base,
      applied: false,
      sandboxResult,
      blockedGate: "sandbox",
      blockedReason: `sandbox validation failed: ${sandboxResult.reason ?? "no reason given"}`
    };
  }

  // 3. VERIFY THE SIGNED SKILL-ARTIFACT — manifest + (verified) signature + clean scan. Fail-closed.
  const skillVerification = verifyOmegaSkillArtifact(artifact, verification ?? {});
  if (!skillVerification.ok) {
    return {
      ...base,
      applied: false,
      sandboxResult,
      signatureVerified: false,
      blockedGate: "signature",
      blockedReason: `skill-artifact verification failed: ${skillVerification.blockedReason ?? "blocked"}`
    };
  }

  // 4. REGISTER — both gates passed; materialize the proven tool and register it into the LIVE registry.
  let tool: ToolDefinition;
  try {
    tool = toolFactory(proposal, artifact);
  } catch (error) {
    return {
      ...base,
      applied: false,
      sandboxResult,
      signatureVerified: true,
      blockedGate: "registration",
      blockedReason: `tool factory failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  try {
    registry.register(tool);
  } catch (error) {
    // Registration failed (e.g. duplicate name) — nothing was applied; report fail-closed.
    return {
      ...base,
      applied: false,
      sandboxResult,
      signatureVerified: true,
      blockedGate: "registration",
      blockedReason: `registry.register failed: ${error instanceof Error ? error.message : String(error)}`
    };
  }

  const registeredName = tool.name;
  const reversible = typeof registry.unregister === "function";
  let rolledBack = false;
  const rollback = (): boolean => {
    if (rolledBack || typeof registry.unregister !== "function") {
      return false;
    }
    const removed = registry.unregister(registeredName);
    if (removed) {
      rolledBack = true;
    }
    return removed;
  };

  return {
    ...base,
    applied: true,
    sandboxResult,
    signatureVerified: true,
    registeredName,
    reversible,
    rollback
  };
}

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

/** Type guard: true iff `value` is a {@link ToolSelfExtensionReceipt}. */
export function isToolSelfExtensionReceipt(value: unknown): value is ToolSelfExtensionReceipt {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["protocol"] === OMEGA_TOOL_SELF_EXTENSION_PROTOCOL &&
    typeof (value as Record<string, unknown>)["applied"] === "boolean" &&
    "proposal" in value &&
    "gap" in value
  );
}
