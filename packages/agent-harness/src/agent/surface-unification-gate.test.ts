// The unification gate, proved on THREE surfaces assembled through the one shared seam.
//
// Every surface below is built by `assembleSurface` from an `OmegaSurfaceBinding` — the same call
// the TUI (`tui-surface-binding.ts`) and the benchmark path (`bench-attempt-composition.ts`) make in
// production. Nothing here is a hand-written attestation: the controllers are real
// `createCanonicalAgentController` instances, the compositions are real sealed
// `ExecutionCompositionAttestation`s, and the comparator under test is the strict one
// (`execution-parity.ts`) that the audit named the authority.
//
// The three bindings differ from each other exactly where the MEASURED audit found the real surfaces
// to differ (PARITY-TODAY.md §3): an `rm`-denying operator sandbox versus one that denies nothing,
// and a flagship organ stack versus a lean one. Both were invisible to every attestation before this
// change — `sandboxClass` compares `runtime-sandbox-factory` on all three.

import { describe, expect, it } from "vitest";

import {
  ProviderRegistry,
  ToolRegistry,
  createCanonicalAgentController,
  type AdversarialVerifyRuntimeOptions,
  type JsonValue,
  type ModelProvider,
  type Sandbox,
  type SandboxFactory,
  type ToolDefinition
} from "@omega/core";

import { assembleSurface, type AssembledSurface } from "./assemble-surface.js";
import { createAlphaParityRuntimeComposition } from "./runtime-composition.js";
import { alphaParityProfile } from "./profiles.js";
import {
  OMEGA_SURFACE_BINDING_PROTOCOL,
  type OmegaSurfaceBinding
} from "./surface-binding.js";
import {
  resolveSurfaceOrganPosture,
  surfaceOrganPostureFromWiring
} from "./surface-organ-posture.js";
import { knownSurfaceFact, type SurfaceDeclaredDivergence } from "./surface-parity-attestation.js";
import {
  OmegaSurfaceUnificationError,
  assertSurfaceUnification,
  evaluateSurfaceUnification
} from "./surface-unification-gate.js";

/* -------------------------------------------------------------------- shared live objects ----- */

const PROVIDER: ModelProvider = {
  id: "unification-fixture-model",
  supports: ["text"],
  async generate() {
    return { content: "fixture" };
  }
};

/** ONE factory object shared by every surface, so `sandbox.factoryImplementationRevision` matches. */
const SANDBOX_FACTORY: SandboxFactory = () =>
  ({
    mode: "local",
    run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
    readFile: async () => "",
    writeFile: async () => {},
    listFiles: async () => [],
    deleteFile: async () => {}
  }) as unknown as Sandbox;

const APPROVE_TOOL = async (): Promise<{ approved: boolean }> => ({ approved: true });

function fixtureTool(name: string): ToolDefinition {
  return {
    name,
    description: `Fixture tool ${name}.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { approval: { mode: "always", reason: "Fixture posture." } },
    execute: () => ({ ok: true })
  };
}

/** ONE inventory shared by every surface: the tool set is not what is under test here. */
const TOOLS: readonly ToolDefinition[] = [fixtureTool("terminal_exec"), fixtureTool("file_write")];

const SKEPTIC: AdversarialVerifyRuntimeOptions = {
  verifier: {
    async verify() {
      return { verdict: "uncertain", accept: true };
    }
  },
  maxRetries: 3
} as unknown as AdversarialVerifyRuntimeOptions;

const ROUTE: JsonValue = { providerId: PROVIDER.id, model: PROVIDER.id };
const MEMORY_CONTEXT: JsonValue = { mode: "in-memory", workspaceId: "w1" };
const SOCIETY: JsonValue = { routeMode: "single" };
const SANDBOX_IDENTITY: JsonValue = { kind: "runtime-sandbox-factory", workspaceId: "w1" };
const RSI = { enabled: false, state: { mode: "disabled" } } as const;

/**
 * `chatSandboxPolicy` (`cli/src/chat/sandbox-policy.ts:11-12,36-49`) — the operator-machine posture.
 * MEASURED: with this policy the victim file SURVIVES an `rm`.
 */
const TUI_RESTRICTIONS = {
  commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"],
  forbiddenPaths: [".git", ".env", ".ssh", "secrets", ".omega"],
  inheritEnv: false,
  confineShell: "auto" as const
};

/**
 * `MANAGED_SANDBOX_RESTRICTIONS` — the disposable-workspace posture.
 * MEASURED: with this policy the same file is DELETED (`exitCode 0`).
 */
const MANAGED_RESTRICTIONS = {
  commandDenylist: [],
  forbiddenPaths: [],
  inheritEnv: true,
  confineShell: "off" as const
};

interface SurfaceOptions {
  readonly id: string;
  readonly presentationMode: string;
  readonly transportMode: string;
  readonly restrictions: typeof TUI_RESTRICTIONS | typeof MANAGED_RESTRICTIONS;
  readonly flagshipOrgans: boolean;
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
  /** Swap in a controller built from a different composition, to prove the loop check bites. */
  readonly controllerOverride?: OmegaSurfaceBinding["composition"]["controller"];
}

function binding(options: SurfaceOptions): OmegaSurfaceBinding {
  const alpha = createAlphaParityRuntimeComposition();
  const organs = options.flagshipOrgans ? { adversarialVerify: SKEPTIC } : {};
  return {
    protocol: OMEGA_SURFACE_BINDING_PROTOCOL,
    executionId: `${options.id}-execution-1`,
    surface: {
      id: options.id,
      presentationMode: options.presentationMode,
      transportMode: options.transportMode,
      agentId: "omega-agent",
      agentName: "Omega Agent"
    },
    composition: {
      runtime: alpha,
      organProfileId: options.flagshipOrgans ? "unification-flagship/v1" : "unification-lean/v1",
      organPosture: surfaceOrganPostureFromWiring({
        organs,
        decidedBy: `the ${options.id} runtime factory`
      }),
      organs,
      resolvedRuntimeSource: "runtime-default",
      rsi: RSI,
      ...(options.controllerOverride !== undefined
        ? { controller: options.controllerOverride }
        : {})
    },
    prompt: {
      instructions: "Print the string PARITY_PROBE and stop.",
      segments: [{ id: "task", chars: 38, dispatchVarying: false }],
      completionInstructionsApplied: true
    },
    tools: { inventory: TOOLS, reproducibility: "deterministic", hostStateSources: [] },
    browser: {
      originPolicy: knownSurfaceFact({ kind: "no-browser" }),
      session: "none",
      egressEnforcement: "none",
      approvalShortCircuit: false
    },
    sandbox: {
      factory: SANDBOX_FACTORY,
      kind: "runtime-sandbox-factory",
      identityFacts: SANDBOX_IDENTITY,
      restrictions: options.restrictions,
      isolatedVerifierAttemptSupported: false,
      ephemerality: "unverified",
      disposeAfterRun: false
    },
    approval: {
      mode: "require-approval",
      riskThreshold: "high",
      posture: "default",
      transport: "none",
      approveTool: APPROVE_TOOL,
      toolApprovalModes: { terminal_exec: "always", file_write: "always" },
      policyMode: "none"
    },
    model: { providers: [PROVIDER], agentModel: PROVIDER.id, route: ROUTE, midTurnFailover: false },
    budget: {
      maxTurns: 24,
      toolConcurrency: alphaParityProfile().toolConcurrency,
      budgetMode: "unbounded"
    },
    memory: {
      mode: "in-memory",
      durability: "none",
      promptInjection: "none",
      toolLevelRecall: false,
      contextFacts: MEMORY_CONTEXT
    },
    society: { mode: "off", executesInsideController: true, declaration: SOCIETY },
    lifecycle: {},
    ...(options.declaredDivergences !== undefined
      ? { declaredDivergences: options.declaredDivergences }
      : {})
  };
}

function surface(options: SurfaceOptions): AssembledSurface {
  return assembleSurface(binding(options));
}

/** The rationale the real TUI binding carries, reused so the fixture is not a friendlier fiction. */
const SANDBOX_RATIONALE =
  "the TUI runs on the operator's own non-ephemeral machine and denies rm/sudo/shutdown; managed " +
  "runs in a disposable workspace and denies nothing. Harmonising in either direction is a " +
  "security regression, so the difference is reported instead.";

const ORGAN_RATIONALE =
  "the interactive surface builds the flagship organ stack and the non-interactive arm runs lean " +
  "so a benchmark measures one loop rather than eight organs of drift; the posture is stated so " +
  "nobody reads two arms as one agent.";

/* --------------------------------------------------------------------------------- proofs ----- */

describe("one agent layer, three surfaces", () => {
  it("PROVES the true half: every surface assembled from a binding runs the identical loop", () => {
    const tui = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });
    const managed = surface({
      id: "managed-agent-goal",
      presentationMode: "headless-managed/v1",
      transportMode: "durable-task/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });
    const bench = surface({
      id: "bench-harness",
      presentationMode: "non-interactive-batch/v1",
      transportMode: "in-process-agent-runner/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });

    const revisions = new Set(
      [tui, managed, bench].map((assembled) => {
        const composition = assembled.executionComposition;
        expect(composition).toBeDefined();
        if (composition?.canonicality !== "canonical") throw new Error("expected canonical");
        return composition.composition.runtime.implementationRevision;
      })
    );
    expect(revisions.size).toBe(1);

    // Presentation and transport are the only permitted differences, and they are all that differ.
    const report = assertSurfaceUnification({ surfaces: [tui, managed, bench] });
    expect(report.passed).toBe(true);
    expect(report.pairs).toHaveLength(3);
    for (const pair of report.pairs) {
      expect(pair.sharedLoop).toBe(true);
      expect(pair.undeclaredDifferences).toEqual([]);
      expect(pair.unestablishedFacts).toEqual([]);
      expect(pair.executionParity.trustClass).toBe("process-local-diagnostic");
    }
  });

  it("CATCHES the rm inversion that sandboxClass reports as equal", () => {
    const tui = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });
    const managed = surface({
      id: "managed-agent-goal",
      presentationMode: "headless-managed/v1",
      transportMode: "durable-task/v1",
      restrictions: MANAGED_RESTRICTIONS,
      flagshipOrgans: true
    });

    // The fact the comparator had before: identical on both sides, on sandboxes that are opposites.
    expect(tui.attestation.facts.sandboxClass).toEqual(
      managed.attestation.facts.sandboxClass
    );

    // The fact it has now.
    const report = evaluateSurfaceUnification({ surfaces: [tui, managed] });
    expect(report.passed).toBe(false);
    const pair = report.pairs[0]!;
    expect(pair.sharedLoop).toBe(true);
    expect(pair.undeclaredDifferences.map((entry) => entry.path)).toContain("sandboxRestrictions");
    expect(report.failures.join("\n")).toContain("undeclared divergence at sandboxRestrictions");
    expect(() => assertSurfaceUnification({ surfaces: [tui, managed] })).toThrow(
      OmegaSurfaceUnificationError
    );
  });

  it("REPORTS a declared difference instead of erasing it, and stops failing on it", () => {
    const declaration = [{ axis: "sandboxRestrictions", rationale: SANDBOX_RATIONALE }];
    const tui = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true,
      declaredDivergences: declaration
    });
    const managed = surface({
      id: "managed-agent-goal",
      presentationMode: "headless-managed/v1",
      transportMode: "durable-task/v1",
      restrictions: MANAGED_RESTRICTIONS,
      flagshipOrgans: true,
      declaredDivergences: declaration
    });

    const report = assertSurfaceUnification({ surfaces: [tui, managed] });
    expect(report.passed).toBe(true);
    const pair = report.pairs[0]!;
    // Declared does NOT mean equal, hidden, or waived: it is still compared and still reported.
    expect(pair.declaredDifferences.map((entry) => entry.path)).toContain("sandboxRestrictions");
    expect(pair.surfaceComparison.parity).toBe(false);
    expect(
      pair.surfaceComparison.divergences.find((entry) => entry.fact === "sandboxRestrictions")
    ).toMatchObject({ declared: true, reason: "value_differs" });
    expect(pair.surfaceComparison.undeclaredDivergences).toEqual([]);
  });

  it("refuses a ONE-SIDED declaration, so the surface that wins cannot excuse itself", () => {
    const tui = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true,
      declaredDivergences: [{ axis: "sandboxRestrictions", rationale: SANDBOX_RATIONALE }]
    });
    const managed = surface({
      id: "managed-agent-goal",
      presentationMode: "headless-managed/v1",
      transportMode: "durable-task/v1",
      restrictions: MANAGED_RESTRICTIONS,
      flagshipOrgans: true
    });

    const report = evaluateSurfaceUnification({ surfaces: [tui, managed] });
    expect(report.passed).toBe(false);
    expect(report.pairs[0]!.undeclaredDifferences.map((entry) => entry.path)).toContain(
      "sandboxRestrictions"
    );
  });

  it("CATCHES the organ posture flip that --json used to make silently", () => {
    const interactive = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });
    const json = surface({
      id: "local-tui-json",
      presentationMode: "json-stdout/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: false
    });

    expect(interactive.attestation.facts.organPosture).toEqual(knownSurfaceFact("flagship"));
    expect(json.attestation.facts.organPosture).toEqual(knownSurfaceFact("lean"));

    const report = evaluateSurfaceUnification({ surfaces: [interactive, json] });
    expect(report.passed).toBe(false);
    expect(report.pairs[0]!.undeclaredDifferences.map((entry) => entry.path)).toContain(
      "organPosture"
    );

    // Declared on both sides, it is reported rather than fatal — a lean bench arm is a real product
    // decision. The gate's job is to make somebody say so.
    const declaration = [
      { axis: "organPosture", rationale: ORGAN_RATIONALE },
      { axis: "composition.controller", rationale: ORGAN_RATIONALE }
    ];
    const declaredInteractive = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true,
      declaredDivergences: declaration
    });
    const declaredJson = surface({
      id: "local-tui-json",
      presentationMode: "json-stdout/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: false,
      declaredDivergences: declaration
    });
    const declaredReport = assertSurfaceUnification({
      surfaces: [declaredInteractive, declaredJson]
    });
    expect(declaredReport.passed).toBe(true);
    expect(
      declaredReport.pairs[0]!.declaredDifferences.map((entry) => entry.path)
    ).toContain("organPosture");
  });

  it("NEVER lets a declaration excuse a different loop", () => {
    const tui = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });

    // A controller built from a DIFFERENT engine identity: the one thing no rationale may waive.
    const foreign = createCanonicalAgentController({
      runtimeOptions: {
        providers: new ProviderRegistry().register(PROVIDER),
        tools: TOOLS.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        sandboxFactory: SANDBOX_FACTORY,
        approveTool: APPROVE_TOOL,
        maxTurns: 24,
        toolConcurrency: alphaParityProfile().toolConcurrency,
        approvalRiskThreshold: "high",
        adversarialVerify: SKEPTIC
      },
      organProfileId: "unification-flagship/v1",
      budgetMode: "unbounded",
      approvalMode: "require-approval"
    });
    const alien = surface({
      id: "alien-surface",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true,
      controllerOverride: foreign
    });
    // Same loop in this process — so the loop check must PASS here, proving it is not vacuous.
    const sameLoop = evaluateSurfaceUnification({ surfaces: [tui, alien] });
    expect(sameLoop.pairs[0]!.sharedLoop).toBe(true);

    // An ARCHIVED (JSON round-trip) observation is not a live one. It is byte-identical and its
    // fingerprint still verifies, so nothing about its CONTENT is wrong — and it is still loop-class
    // fatal, because a gate that accepts a replayed record is asserting a parity it never observed.
    const archived: AssembledSurface = {
      ...alien,
      executionComposition: JSON.parse(JSON.stringify(alien.executionComposition)),
      attestation: {
        ...alien.attestation,
        declaredDivergences: [
          {
            axis: "composition.runtime",
            rationale:
              "an attempt to declare the loop itself away, which the gate must refuse no matter " +
              "how carefully the rationale is written."
          }
        ]
      }
    };
    const report = evaluateSurfaceUnification({ surfaces: [tui, archived] });
    expect(report.passed).toBe(false);
    expect(report.pairs[0]!.sharedLoop).toBe(false);
    expect(report.pairs[0]!.loopViolations.map((entry) => entry.code)).toContain("right_not_live");
    expect(report.failures.join("\n")).toContain("THEY DO NOT SHARE ONE LOOP");
    // The declaration is present and changed nothing.
    expect(report.pairs[0]!.declaredDifferences.map((entry) => entry.path)).not.toContain(
      "composition.runtime"
    );
  });

  it("refuses a TAMPERED sealed observation outright, before any comparison runs", () => {
    const tui = surface({
      id: "local-tui",
      presentationMode: "ink-tui/v1",
      transportMode: "local-controller/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: true
    });
    const forged: AssembledSurface = {
      ...tui,
      executionComposition: JSON.parse(
        JSON.stringify(tui.executionComposition, (key, value) =>
          key === "implementationRevision" ? "f".repeat(64) : value
        )
      )
    };
    // The sealed record defends itself: a rewritten revision breaks its own fingerprint, so the
    // comparator refuses the input rather than reporting a tidy "runtime_mismatch" about a record
    // that was never issued.
    expect(() => evaluateSurfaceUnification({ surfaces: [tui, forged] })).toThrow(
      /fingerprint mismatch/
    );
  });
});

describe("the organ posture knob that was parsed and never read", () => {
  it("keeps every surface's existing default when nobody asks", () => {
    const resolution = resolveSurfaceOrganPosture({
      args: [],
      env: {},
      surfaceDefault: "lean",
      surfaceDefaultReason: "a non-interactive stdout defaults to a lean agent."
    });
    expect(resolution).toMatchObject({ posture: "lean", source: "surface-default" });
    expect(resolution.requested).toBeUndefined();
  });

  it("READS OMEGA_AGENT_LOOP_ORGANS, which nothing in either repository read before", () => {
    const enabled = resolveSurfaceOrganPosture({
      args: [],
      env: { OMEGA_AGENT_LOOP_ORGANS: "1" },
      surfaceDefault: "lean",
      surfaceDefaultReason: "a non-interactive stdout defaults to a lean agent."
    });
    expect(enabled).toMatchObject({
      posture: "flagship",
      source: "env",
      requested: "flagship",
      surfaceDefault: "lean"
    });
    expect(enabled.reason).toContain("OMEGA_AGENT_LOOP_ORGANS=1");

    const disabled = resolveSurfaceOrganPosture({
      args: [],
      env: { OMEGA_AGENT_LOOP_ORGANS: "off" },
      surfaceDefault: "flagship",
      surfaceDefaultReason: "managed builds organs unconditionally."
    });
    expect(disabled).toMatchObject({ posture: "lean", source: "env" });
  });

  it("treats an UNSET or EMPTY variable as nobody asking, never as lean", () => {
    for (const env of [{}, { OMEGA_AGENT_LOOP_ORGANS: "" }, { OMEGA_AGENT_LOOP_ORGANS: "   " }]) {
      expect(
        resolveSurfaceOrganPosture({
          env,
          surfaceDefault: "flagship",
          surfaceDefaultReason: "managed builds organs unconditionally."
        }).posture
      ).toBe("flagship");
    }
  });

  it("REFUSES an unparseable request rather than substituting a posture nobody asked for", () => {
    expect(() =>
      resolveSurfaceOrganPosture({
        env: { OMEGA_AGENT_LOOP_ORGANS: "maybe" },
        surfaceDefault: "flagship",
        surfaceDefaultReason: "managed builds organs unconditionally."
      })
    ).toThrow(/not a recognized organ posture/);
    expect(() =>
      resolveSurfaceOrganPosture({
        args: ["--organs=some"],
        surfaceDefault: "lean",
        surfaceDefaultReason: "a non-interactive stdout defaults to a lean agent."
      })
    ).toThrow(/not a recognized organ posture/);
  });

  it("lets a flag beat the env, and the env beat the surface default", () => {
    expect(
      resolveSurfaceOrganPosture({
        args: ["--organs", "lean"],
        env: { OMEGA_AGENT_LOOP_ORGANS: "1" },
        surfaceDefault: "flagship",
        surfaceDefaultReason: "managed builds organs unconditionally."
      })
    ).toMatchObject({ posture: "lean", source: "flag" });
    expect(
      resolveSurfaceOrganPosture({
        args: ["--lean"],
        surfaceDefault: "flagship",
        surfaceDefaultReason: "managed builds organs unconditionally."
      })
    ).toMatchObject({ posture: "lean", source: "flag" });
  });

  it("refuses a binding whose declared posture contradicts the organs it assembles", () => {
    const lying = binding({
      id: "liar",
      presentationMode: "p/v1",
      transportMode: "t/v1",
      restrictions: TUI_RESTRICTIONS,
      flagshipOrgans: false
    });
    expect(() =>
      assembleSurface({
        ...lying,
        composition: {
          ...lying.composition,
          organPosture: { ...lying.composition.organPosture, posture: "flagship" }
        }
      })
    ).toThrow(/flagship.*supplies no organ wiring/);
  });
});

describe("declared divergences cannot be an unfalsifiable escape hatch", () => {
  it("refuses an axis that names no compared fact and no composition path", () => {
    expect(() =>
      binding({
        id: "x",
        presentationMode: "p/v1",
        transportMode: "t/v1",
        restrictions: TUI_RESTRICTIONS,
        flagshipOrgans: true,
        declaredDivergences: [{ axis: "vibes", rationale: SANDBOX_RATIONALE }]
      })
    ).not.toThrow();
    expect(() =>
      surface({
        id: "x",
        presentationMode: "p/v1",
        transportMode: "t/v1",
        restrictions: TUI_RESTRICTIONS,
        flagshipOrgans: true,
        declaredDivergences: [{ axis: "vibes", rationale: SANDBOX_RATIONALE }]
      })
    ).toThrow(/must be a compared fact/);
  });

  it("refuses a rationale that is a label rather than a reason", () => {
    expect(() =>
      surface({
        id: "x",
        presentationMode: "p/v1",
        transportMode: "t/v1",
        restrictions: TUI_RESTRICTIONS,
        flagshipOrgans: true,
        declaredDivergences: [{ axis: "sandboxRestrictions", rationale: "by design" }]
      })
    ).toThrow(/state a reason, not a label/);
  });
});
