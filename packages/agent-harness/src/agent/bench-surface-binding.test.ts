// Does moving the benchmark surface onto `assembleSurface` change what the benchmark IS?
//
// The oracle is the surface's OWN pre-migration assembly, rebuilt here independently: a `createOmega`
// app with exactly the arguments `create-harness-agent.ts` used to pass, plus
// `observeBenchSurfaceComposition`. Every proof asserts BOTH halves, so neither can be vacuous:
//   (a) the binding-assembled controller's receipt fingerprint equals the `createOmega` controller's;
//   (b) the emitted `SurfaceParityAttestation` is deep-equal and the execution-composition
//       `attestationFingerprint` is byte-equal to what the surface emitted before.
// A third assertion — `path === "surface-binding"` — proves the shared seam actually ran, because
// the fallback would produce an identical record and an identical-record test alone could not tell
// them apart.

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  createOmega,
  createSandbox,
  type AgentSpec,
  type ModelProvider,
  type Sandbox,
  type SandboxFactory,
  type ToolDefinition
} from "@omega/core";

import { assembleSurface } from "./assemble-surface.js";
import {
  benchBrowserOriginPolicy,
  observeBenchSurfaceComposition
} from "./bench-surface-attestation.js";
import {
  benchSurfaceBindingGaps,
  composeBenchAttempt
} from "./bench-attempt-composition.js";
import {
  BENCH_SANDBOX_RESTRICTIONS,
  benchOrganPosture,
  createBenchSurfaceBinding,
  type BenchSurfaceBindingInput
} from "./bench-surface-binding.js";
import { agent } from "@omega/core";
import { buildGovernance, type GovernanceWiring } from "./governance.js";
import {
  alphaParityProfile,
  fullProfile,
  leanProfile,
  societyProfile,
  type HarnessProfile
} from "./profiles.js";
import {
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED,
  createHarnessRuntimeComposition,
  type HarnessExecutedVerificationIdentity
} from "./runtime-composition.js";
import { buildHarnessToolkit, narrowTools } from "./toolkit.js";
import { knownSurfaceFact } from "./surface-parity-attestation.js";

const PROVIDER: ModelProvider = new EchoModelProvider();
const workdirs: string[] = [];

afterEach(() => {
  while (workdirs.length > 0) {
    const dir = workdirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function scratchSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "bench-binding-"));
  workdirs.push(dir);
  return createSandbox({ mode: "local", root: dir });
}

interface AttemptFixture {
  readonly input: BenchSurfaceBindingInput;
  readonly agentSpec: AgentSpec;
  readonly tools: readonly ToolDefinition[];
  readonly governance: GovernanceWiring;
  readonly sandboxFactory: SandboxFactory;
  readonly isolatedVerifierFactory?: SandboxFactory;
}

/**
 * One attempt's inputs, assembled the way `create-harness-agent.ts` assembles them: the real
 * toolkit, the real governance wiring, the real composition, the real agent spec.
 */
function attemptFixture(options: {
  readonly profile: HarnessProfile;
  readonly executionId: string;
  readonly allowedTools?: readonly string[];
  readonly taskMaxTurns?: number;
  readonly isolatedVerifier?: boolean;
  readonly extraTools?: readonly ToolDefinition[];
}): AttemptFixture {
  const requested = options.profile;
  const executedVerification = executedVerificationIdentityFor(
    requested,
    options.isolatedVerifier === true
  );
  const composition = createHarnessRuntimeComposition({
    profile: requested,
    executedVerificationIdentity: executedVerification
  });
  const profile = composition.profile;
  const baseInstructions = "You are Omega, a rigorous autonomous agent.";
  const instructions = composition.composeInstructions(baseInstructions);
  const extraTools = [...(options.extraTools ?? [])];
  const toolkit = buildHarnessToolkit({
    webSearch: profile.webSearch,
    fullAccess: profile.governance.approval === "auto-approve",
    ...(extraTools.length > 0 ? { extraTools } : {})
  });
  const tools =
    options.allowedTools !== undefined
      ? narrowTools(toolkit.tools, options.allowedTools)
      : toolkit.tools;
  const sandbox = scratchSandbox();
  const governance = buildGovernance({
    config: profile.governance,
    profileId: profile.id,
    tools
  });
  const organs = composition.buildOrgans({ provider: PROVIDER });
  const harnessAgent = agent({
    id: `harness-${profile.id}`,
    name: "Omega Harness Agent",
    instructions,
    model: PROVIDER.id,
    tools: [...tools]
  });
  const sandboxFactory: SandboxFactory = () => sandbox;
  const isolatedVerifierFactory: SandboxFactory | undefined =
    options.isolatedVerifier === true ? () => scratchSandbox() : undefined;
  const maxTurns = options.taskMaxTurns ?? profile.maxTurns;
  const input: BenchSurfaceBindingInput = {
    executionId: options.executionId,
    profile,
    composition,
    executedVerification,
    agentSpec: harnessAgent.spec,
    baseInstructions,
    tools,
    organs,
    governance,
    provider: PROVIDER,
    sandboxFactory,
    hostSuppliedSandboxFactory: false,
    ...(isolatedVerifierFactory !== undefined
      ? { isolatedVerifierFactory }
      : {}),
    isolatedVerifierAttemptSupported: options.isolatedVerifier === true,
    maxTurns,
    modelRoute: {
      providerId: PROVIDER.id,
      agentModel: PROVIDER.id,
      injectedProvider: true,
      requestedModelSpec: null,
      spendBudgeted: false
    },
    memoryContext: { mode: "fresh-per-task", durableMindMounted: false },
    societyDeclaration: {
      mechanism: "harness-orchestrated/v1",
      mode: profile.society === false ? "off" : profile.society.mode ?? "flat",
      maxPeerRounds: profile.society === false ? null : profile.society.maxPeerRounds ?? null
    },
    sandboxIdentity: {
      mode: sandbox.mode,
      hostSuppliedSandboxFactory: false,
      isolatedVerifierAttemptAvailable: options.isolatedVerifier === true
    },
    browserOriginPolicy: benchBrowserOriginPolicy(extraTools.map((tool) => tool.name))
  };
  return {
    input,
    agentSpec: harnessAgent.spec,
    tools,
    governance,
    sandboxFactory,
    ...(isolatedVerifierFactory !== undefined ? { isolatedVerifierFactory } : {})
  };
}

function executedVerificationIdentityFor(
  profile: HarnessProfile,
  isolatedVerifier: boolean
): HarnessExecutedVerificationIdentity {
  const declared = profile.organs.adversarialVerify;
  if (declared === false || declared.mode !== "executed_spec") {
    return { isolationUnavailable: "not-applicable", verifierImplementationId: "not-applicable" };
  }
  return {
    isolationUnavailable: declared.isolationUnavailable,
    verifierImplementationId: isolatedVerifier
      ? OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED
      : OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
  };
}

/**
 * The composition `create-harness-agent.ts` produced BEFORE this migration: a hand-assembled
 * `createOmega` app, then a separate observation. Rebuilt here rather than imported so the reference
 * cannot drift into being the thing under test.
 */
function preMigrationComposition(fixture: AttemptFixture): {
  readonly controller: ReturnType<typeof createOmega>["controller"];
  readonly surface: ReturnType<typeof observeBenchSurfaceComposition>;
} {
  const input = fixture.input;
  const app = createOmega({
    providers: [input.provider],
    sandboxFactory: fixture.sandboxFactory,
    ...(fixture.isolatedVerifierFactory !== undefined
      ? { executedVerifierSandboxFactory: fixture.isolatedVerifierFactory }
      : {}),
    disposeSandboxAfterRun: true,
    maxTurns: input.maxTurns,
    toolConcurrency: input.profile.toolConcurrency,
    approvalRiskThreshold: "high",
    ...fixture.governance,
    ...input.organs,
    agents: [{ spec: fixture.agentSpec, tools: [...fixture.tools] }],
    defaultAgent: fixture.agentSpec.id
  });
  return {
    controller: app.controller,
    surface: observeBenchSurfaceComposition({
      controller: app.controller,
      agentSpec: fixture.agentSpec,
      mountedToolNames: fixture.agentSpec.tools ?? [],
      executionId: input.executionId,
      profile: input.profile,
      executedVerification: input.executedVerification,
      effectiveMaxTurns: input.maxTurns,
      modelRoute: input.modelRoute,
      memoryContext: input.memoryContext,
      societyDeclaration: input.societyDeclaration,
      sandboxIdentity: input.sandboxIdentity,
      browserOriginPolicy: input.browserOriginPolicy,
      // The pre-migration reference states the SAME two facts from the same helpers the migrated
      // path uses, so the equality below still proves the migration preserves behaviour rather than
      // proving two literals were typed the same.
      sandboxRestrictions: knownSurfaceFact(BENCH_SANDBOX_RESTRICTIONS),
      organPosture: knownSurfaceFact(benchOrganPosture(input.organs).posture)
    })
  };
}

function expectMigrationIsBehaviourPreserving(fixture: AttemptFixture): void {
  const composed = composeBenchAttempt(fixture.input);
  const reference = preMigrationComposition(fixture);

  // (0) The shared seam actually ran. Without this the record equality below proves nothing, because
  // the unmigrated fallback emits the same record by construction.
  expect(composed.path).toBe("surface-binding");
  expect(composed.gaps).toEqual([]);

  // (a) The controller the binding builds IS the controller the surface built by hand.
  expect(composed.controller.receipt.fingerprint).toBe(reference.controller.receipt.fingerprint);

  // (b) The record is what the surface emitted before, fact for fact and byte for byte.
  expect(composed.surface.surfaceParity).toEqual(reference.surface.surfaceParity);
  expect(composed.surface.executionComposition?.attestationFingerprint).toBe(
    reference.surface.executionComposition?.attestationFingerprint
  );
  expect(composed.surface.executionComposition?.attestationFingerprint).toMatch(/^[0-9a-f]{64}$/u);
}

describe("the bench surface assembles through OmegaSurfaceBinding without changing what it is", () => {
  it("lean: zero organs, model-skeptic absent, 1,000-turn cap", () => {
    const fixture = attemptFixture({ profile: leanProfile(), executionId: "bench-lean-1" });
    expectMigrationIsBehaviourPreserving(fixture);
    const composed = composeBenchAttempt(fixture.input);
    expect(composed.surface.surfaceParity.facts.maxTurns).toEqual(knownSurfaceFact(1_000));
    expect(composed.surface.surfaceParity.facts.verifier).toEqual(
      knownSurfaceFact({
        mode: "none",
        isolationUnavailable: "not-applicable",
        implementationId: "not-applicable"
      })
    );
  });

  it("full: every organ on, forge engine mutating the live registry", () => {
    const fixture = attemptFixture({ profile: fullProfile(), executionId: "bench-full-1" });
    expectMigrationIsBehaviourPreserving(fixture);
  });

  it("full with a task-level turn cap and an allowedTools narrowing", () => {
    const fixture = attemptFixture({
      profile: fullProfile(),
      executionId: "bench-full-narrow",
      taskMaxTurns: 3,
      allowedTools: ["file_read", "file_write", "shell"]
    });
    expectMigrationIsBehaviourPreserving(fixture);
    const composed = composeBenchAttempt(fixture.input);
    // The cap the loop was GIVEN, not the profile literal.
    expect(composed.surface.surfaceParity.facts.maxTurns).toEqual(knownSurfaceFact(3));
  });

  it("alpha-parity with an isolated verifier: fail-closed posture, unidentified implementation", () => {
    const fixture = attemptFixture({
      profile: alphaParityProfile(),
      executionId: "bench-alpha-1",
      isolatedVerifier: true
    });
    expectMigrationIsBehaviourPreserving(fixture);
    const composed = composeBenchAttempt(fixture.input);
    // A host-supplied verifier carries no implementation identity, so a real isolated verifier
    // cannot be told apart from an always-accepting stub: the fact stays UNKNOWN, exactly as the
    // pre-migration observer reported it.
    expect(composed.surface.surfaceParity.facts.verifier.known).toBe(false);
    expect(composed.surface.surfaceParity.facts.maxTurns).toEqual(
      knownSurfaceFact(Number.MAX_SAFE_INTEGER)
    );
  });

  it("alpha-parity with NO verifier host: executed-spec declared, unavailable implementation", () => {
    const fixture = attemptFixture({
      profile: {
        ...alphaParityProfile(),
        id: "alpha-abstain-probe",
        organs: {
          ...alphaParityProfile().organs,
          adversarialVerify: {
            mode: "executed_spec",
            maxRetries: 3,
            onError: "block",
            isolationUnavailable: "abstain"
          }
        }
      },
      executionId: "bench-alpha-abstain"
    });
    expectMigrationIsBehaviourPreserving(fixture);
    const composed = composeBenchAttempt(fixture.input);
    expect(composed.surface.surfaceParity.facts.verifier).toEqual(
      knownSurfaceFact({
        mode: "executed-spec",
        isolationUnavailable: "abstain",
        implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
      })
    );
  });

  it("society: the harness orchestrates members itself, outside the controller", () => {
    const fixture = attemptFixture({ profile: societyProfile(), executionId: "bench-society-1" });
    expectMigrationIsBehaviourPreserving(fixture);
    const binding = createBenchSurfaceBinding(fixture.input);
    expect(binding.society.mode).toBe("orchestrated");
    expect(binding.society.executesInsideController).toBe(false);
    expect(
      composeBenchAttempt(fixture.input).surface.surfaceParity.facts.societyMode
    ).toEqual(knownSurfaceFact("orchestrated"));
  });

  it("a hard spend ceiling: budgetMode flips from unbounded to block, as the app layer derived it", () => {
    const fixture = attemptFixture({
      profile: leanProfile({
        governance: {
          approval: "auto-approve",
          preActionDeny: false,
          syscallAudit: false,
          spendBudget: { maxRunTokens: 1_000 }
        }
      }),
      executionId: "bench-spend"
    });
    expectMigrationIsBehaviourPreserving(fixture);
    const binding = createBenchSurfaceBinding(fixture.input);
    expect(binding.budget.budgetMode).toBe("block");
    expect(binding.budget.spend).toEqual({ maxRunTokens: 1_000, mode: "block" });
    expect(
      composeBenchAttempt(fixture.input).controller.receipt.identity.budgetMode
    ).toBe("block");
  });

  it("carries the tool-input validation and the seeded echo provider the app layer supplied", () => {
    const fixture = attemptFixture({ profile: leanProfile(), executionId: "bench-defaults" });
    const binding = createBenchSurfaceBinding(fixture.input);
    // `normalizeTools` defaults validation ON (framework.ts:3252); a bare ToolRegistry leaves it off.
    expect(binding.tools.validateInput).toBe(true);
    // `normalizeProviders` seeds an EchoModelProvider into every app registry (framework.ts:3238).
    expect(binding.model.providers.map((provider) => provider.id)).toEqual(["echo", PROVIDER.id]);
    expect(binding.browser.originPolicy).toEqual(knownSurfaceFact({ kind: "no-browser" }));
    expect(binding.sandbox.disposeAfterRun).toBe(true);
    expect(binding.lifecycle).toEqual({});
  });
});

describe("what the binding cannot carry is declared, and that attempt stays unmigrated", () => {
  it("a host-injected sandbox: the harness cannot read a Sandbox's private policy", () => {
    const fixture = attemptFixture({ profile: leanProfile(), executionId: "bench-host-sandbox" });
    const input: BenchSurfaceBindingInput = { ...fixture.input, hostSuppliedSandboxFactory: true };
    const composed = composeBenchAttempt(input);
    expect(composed.path).toBe("unmigrated-direct-assembly");
    expect(composed.gaps.map((gap) => gap.member)).toEqual(["SurfaceSandboxBinding.restrictions"]);
    // The record is still today's: falling back must not cost the attempt its attestation.
    expect(composed.surface.executionComposition?.attestationFingerprint).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("a default-deny pre-action authorizer and a syscall ledger have no binding member", () => {
    const profile = leanProfile({
      governance: { approval: "auto-approve", preActionDeny: true, syscallAudit: true }
    });
    const fixture = attemptFixture({ profile, executionId: "bench-governed" });
    const composed = composeBenchAttempt(fixture.input);
    expect(composed.path).toBe("unmigrated-direct-assembly");
    expect(composed.gaps.map((gap) => gap.member)).toEqual([
      "OmegaRuntimeOptions.preActionAuthorizer",
      "OmegaRuntimeOptions.syscallTable + syscallPrincipal"
    ]);
    // The gate and the ledger are still wired — the whole point of refusing to migrate this attempt.
    expect(composed.controller.runtime.preActionAuthorizer).toBeDefined();
    expect(composed.controller.runtime.syscallTable).toBeDefined();
    expect(composed.controller.receipt.identity.resolvedRuntime.policy.mode).toBe(
      "pre-action+syscall"
    );
  });

  it("a durable unified mind's learning store has no binding member", () => {
    const fixture = attemptFixture({ profile: leanProfile(), executionId: "bench-mind" });
    const gaps = benchSurfaceBindingGaps({
      governance: fixture.governance,
      hostSuppliedSandboxFactory: false,
      learning: { async record() {}, async recall() { return []; } } as never,
      browserOriginPolicy: fixture.input.browserOriginPolicy
    });
    expect(gaps.map((gap) => gap.member)).toEqual(["OmegaRuntimeOptions.learning"]);
  });

  it("a host-declared browser policy other than no-browser leaves browser.session unknowable", () => {
    const fixture = attemptFixture({ profile: leanProfile(), executionId: "bench-browser" });
    const gaps = benchSurfaceBindingGaps({
      governance: fixture.governance,
      hostSuppliedSandboxFactory: false,
      browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" })
    });
    expect(gaps.map((gap) => gap.member)).toEqual(["SurfaceBrowserBinding.session"]);
  });

  it("a binding the validator refuses falls back rather than failing the attempt", () => {
    const fixture = attemptFixture({ profile: leanProfile(), executionId: "bench-bad-id" });
    // `assertOmegaSurfaceBinding` requires a normalized non-empty executionId; the pre-migration
    // observer degraded such a record to `unknown` facts and still ran the attempt.
    const composed = composeBenchAttempt({ ...fixture.input, executionId: "  " });
    expect(composed.path).toBe("unmigrated-direct-assembly");
    expect(composed.gaps.map((gap) => gap.member)).toEqual(["OmegaSurfaceBinding"]);
    expect(composed.surface.surfaceParity.facts.promptHash.known).toBe(false);
  });
});

describe("the tool-ordering gap the contract cannot express is real, not theoretical", () => {
  it("assembleSurface's agent spec sorts tool names; the dispatched spec must not", () => {
    const fixture = attemptFixture({ profile: fullProfile(), executionId: "bench-order" });
    const assembled = assembleSurface(createBenchSurfaceBinding(fixture.input));
    const dispatched = fixture.agentSpec.tools ?? [];
    const assembledNames = assembled.agentSpec.tools ?? [];

    // The orders genuinely differ, and `agent.tools` order is what the model sees
    // (runtime.ts:1443 → ToolRegistry.list maps over the requested names, tools.ts:45).
    expect(assembledNames).not.toEqual(dispatched);
    expect([...assembledNames].sort()).toEqual([...dispatched].sort());
    expect(assembledNames).toEqual([...dispatched].sort());

    // The specs differ in exactly two places and nothing else: the tool ORDER above, and
    // `spec.sandbox`, which `agent()` always sets to `{mode:"none"}` (framework.ts:5312-5316) and
    // `surfaceBindingAgentSpec` does not carry. That field is inert here — the runtime reads it only
    // to build its DEFAULT sandbox factory (runtime.ts:896) and the bench always supplies one — and
    // it enters no composition field, which is why the record is untouched either way.
    expect(fixture.agentSpec.sandbox).toEqual({ mode: "none" });
    expect(assembled.agentSpec.sandbox).toBeUndefined();
    expect({ ...assembled.agentSpec, tools: undefined }).toEqual({
      ...fixture.agentSpec,
      tools: undefined,
      sandbox: undefined
    });
  });
});
