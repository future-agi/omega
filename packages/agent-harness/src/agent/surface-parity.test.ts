// Proves the surface parity gate on the REAL divergences found when the surfaces were
// audited side by side. Two of the four fixtures below are
// live compositions, not literals: the approval/prompt/tool facts come from real
// `createCanonicalAgentController` + `createCanonicalOmegaExecutionCompositionAttestation` output,
// and the verifier/turn-cap facts come from real `createHarnessRuntimeComposition` output.

import { describe, expect, it } from "vitest";

import {
  createCanonicalAgentController,
  createCanonicalOmegaExecutionCompositionAttestation,
  createNonCanonicalOmegaExecutionCompositionAttestation,
  ProviderRegistry,
  ToolRegistry,
  type ModelProvider,
  type OmegaExecutionCompositionSurface,
  type ToolDefinition
} from "@omega/core";

import { alphaParityProfile, fullProfile, type HarnessProfile } from "./profiles.js";

/**
 * The strict execution-composition comparison the gate is authoritative on. Tests must state which
 * they assume: the nine surface facts are legible but NOT exhaustive, and an adversarial review
 * produced four false `transferable` verdicts when the gate relied on them alone (a swapped model
 * provider, an `rm`-permitting sandbox, a stubbed tool with an identical schema, and a JSON clone).
 */
const strictPass = (): OmegaExecutionCompositionParityGateResult => ({
  protocol: "omega-execution-composition-parity-gate/v1",
  status: "passed",
  parity: true,
  trustClass: "process-local-diagnostic",
  leftExecutionId: "exec-left",
  rightExecutionId: "exec-right",
  allowedDifference: { surface: true },
  violations: []
}) as unknown as OmegaExecutionCompositionParityGateResult;

const strictFail = (path: string): OmegaExecutionCompositionParityGateResult => ({
  ...(strictPass() as unknown as Record<string, unknown>),
  status: "failed",
  parity: false,
  violations: [{ code: "composition_mismatch", path, left: "a", right: "b" }]
}) as unknown as OmegaExecutionCompositionParityGateResult;

import {
  OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  createAlphaParityRuntimeComposition,
  createHarnessRuntimeComposition
} from "./runtime-composition.js";
import {
  createSurfaceParityAttestation,
  knownSurfaceFact,
  surfaceParityAttestationFromExecutionComposition,
  surfaceParityFactsFromHarnessComposition,
  unknownSurfaceFact,
  type SurfaceParityAttestation,
  type SurfaceParityFacts
} from "./surface-parity-attestation.js";
import {
  assessBenchmarkSurfaceTransfer,
  compareSurfaceParityAttestations
} from "./surface-parity-gate.js";

// Verbatim from omega/packages/cli/src/chat/tui/live-controller.ts:3582 / the hosted daemon surfaces.
const TUI_SURFACE: OmegaExecutionCompositionSurface = {
  surfaceName: "local-tui",
  presentationMode: "ink-tui/v1",
  transportMode: "local-controller/v1"
};
const MANAGED_SURFACE: OmegaExecutionCompositionSurface = {
  surfaceName: "managed-agent-goal",
  presentationMode: "managed-agent-events/v1",
  transportMode: "managed-task-driver/v1"
};

/**
 * The managed composition as the hosted product assembles it: alpha's organs and completion discipline,
 * re-idded `managed-v1`, with the ABSTAIN posture now stated rather than inherited from the rename
 * (the hosted product's packages/server/src/os-daemon/managed-organ-profile.ts:27-58).
 */
function managedProfile(): HarnessProfile {
  const alpha = alphaParityProfile();
  return {
    ...alpha,
    id: "managed-v1",
    organs: {
      ...alpha.organs,
      adversarialVerify: {
        mode: "executed_spec",
        maxRetries: 3,
        onError: "block",
        isolationUnavailable: "abstain"
      }
    }
  };
}

/**
 * The two facts added when `sandboxClass` was shown to compare EQUAL across an `rm`-denying and an
 * `rm`-permitting sandbox. Every fixture below states them so no comparison in this file can pass on
 * an unstated posture.
 */
const FIXTURE_RESTRICTIONS = knownSurfaceFact({
  commandDenylist: ["rm", "sudo"],
  forbiddenPaths: [".env"],
  inheritEnv: false,
  confineShell: "auto" as const
});
const FIXTURE_NEW_FACTS = {
  sandboxRestrictions: FIXTURE_RESTRICTIONS,
  organPosture: knownSurfaceFact("flagship" as const)
};


function liveComposition(options: {
  readonly approvalMode: string;
  readonly instructions: string;
  readonly toolNames: readonly string[];
  readonly surface: OmegaExecutionCompositionSurface;
  readonly executionId: string;
}) {
  const provider: ModelProvider = {
    id: "fixture-model",
    supports: ["text"],
    async generate() {
      return { content: "fixture" };
    }
  };
  let tools = new ToolRegistry();
  for (const name of [...options.toolNames].sort()) {
    tools = tools.register(fixtureTool(name));
  }
  const controller = createCanonicalAgentController({
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider),
      tools,
      maxTurns: 6,
      // A non-deny approval posture requires a real handler (canonical-agent-controller.ts:249-251).
      approveTool: async () => ({ approved: true }),
      sandboxFactory: () => ({
        mode: "local",
        run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        readFile: async () => "",
        writeFile: async () => {},
        listFiles: async () => [],
        deleteFile: async () => {}
      })
    },
    organProfileId: "omega-organ-profile/surface-parity-test-v1",
    budgetMode: "unbounded",
    approvalMode: options.approvalMode
  });
  return createCanonicalOmegaExecutionCompositionAttestation({
    controller,
    agent: {
      id: "surface-parity-agent",
      name: "Surface Parity Agent",
      instructions: options.instructions,
      model: "fixture-model",
      tools: [...options.toolNames].sort()
    },
    mountedToolNames: [...options.toolNames].sort(),
    executionId: options.executionId,
    surface: options.surface,
    modelRoute: { providerId: "fixture-model", route: "fixture" },
    memoryContext: { mode: "fixture" },
    societyDeclaration: { mode: "single-agent" },
    sandboxIdentity: { kind: "local", workspaceId: "fixture-workspace" },
    rsi: { enabled: false, state: { mode: "disabled" } }
  });
}

function fixtureTool(name: string): ToolDefinition {
  return {
    name,
    description: `Fixture tool ${name}.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: { mode: "never", reason: "Hermetic fixture." } },
    execute: () => ({ ok: true })
  };
}

function declared(
  surface: { id: string; presentationMode: string; transportMode: string },
  facts: SurfaceParityFacts
): SurfaceParityAttestation {
  return {
    protocol: "omega-surface-parity-attestation/v1",
    evidenceClass: "surface-composition",
    surface,
    facts,
    source: { kind: "declared" }
  };
}

describe("surface parity attestation derived from a live execution composition", () => {
  it("reports the TUI always vs managed never approval inversion from real attestations", () => {
    // Both sides are produced by the real core constructors, not hand-written records.
    const tuiObserved = liveComposition({
      // agent-runtime.ts:83-91 — {mode:"always"} on terminal/fileWrite/fileDelete/shell/edit.
      approvalMode: "always",
      instructions: "Interactive operator prompt.",
      toolNames: ["fixture_read"],
      surface: TUI_SURFACE,
      executionId: "tui-execution"
    });
    const managedObserved = liveComposition({
      // the hosted daemon.ts:4419-4422 — autonomy "auto" ⇒ {mode:"never"} on everything risky.
      approvalMode: "never",
      instructions: "Interactive operator prompt.",
      toolNames: ["fixture_read"],
      surface: MANAGED_SURFACE,
      executionId: "managed-execution"
    });

    expect(tuiObserved.canonicality).toBe("canonical");
    expect(managedObserved.canonicality).toBe("canonical");

    const alpha = createAlphaParityRuntimeComposition();
    const managedComposition = createHarnessRuntimeComposition({ profile: managedProfile() });

    const tui = surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
      attestation: tuiObserved,
      surfaceId: "tui",
      // browser-tools-provider/src/index.ts:746-748 — allowedOrigins undefined ⇒ no policy at all.
      browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" }),
      societyMode: knownSurfaceFact("off"),
      ...surfaceParityFactsFromHarnessComposition({
        profile: alpha.profile,
        executedVerification: alpha.provenance.executedVerification
      })
    });
    const managed = surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
      attestation: managedObserved,
      surfaceId: "managed",
      // the hosted daemon.ts:477 — EMPTY_MANAGED_BROWSER_ALLOWED_ORIGINS = Object.freeze([]).
      browserOriginPolicy: knownSurfaceFact({ kind: "allowlist", origins: [] }),
      societyMode: knownSurfaceFact("off"),
      ...surfaceParityFactsFromHarnessComposition({
        profile: managedComposition.profile,
        executedVerification: managedComposition.provenance.executedVerification
      })
    });

    // The prompt, tool inventory, sandbox class and memory mode were held equal on purpose, so the
    // gate must report exactly the three axes that really differ — no more.
    const comparison = compareSurfaceParityAttestations(tui, managed);
    expect(comparison.parity).toBe(false);
    expect(comparison.divergences.map((divergence) => divergence.fact)).toEqual([
      "approvalMode",
      "browserOriginPolicy",
      "verifier"
    ]);
    expect(comparison.divergences[0]).toEqual({
      fact: "approvalMode",
      reason: "value_differs",
      left: "always",
      right: "never",
      declared: false
    });
    expect(comparison.divergences[1]).toEqual({
      fact: "browserOriginPolicy",
      reason: "value_differs",
      left: '{"kind":"unrestricted"}',
      right: '{"kind":"allowlist","origins":[]}',
      declared: false
    });
    expect(comparison.divergences[2]).toMatchObject({
      fact: "verifier",
      reason: "value_differs"
    });
    expect(JSON.parse(comparison.divergences[2]!.left)).toMatchObject({
      isolationUnavailable: "block"
    });
    expect(JSON.parse(comparison.divergences[2]!.right)).toMatchObject({
      isolationUnavailable: "abstain"
    });

    // Facts that were genuinely read off the live attestation, not supplied.
    expect(tui.facts.promptHash).toEqual(managed.facts.promptHash);
    expect(tui.facts.promptHash.known).toBe(true);
    expect(tui.source).toEqual({
      kind: "execution-composition",
      executionId: "tui-execution",
      canonicality: "canonical"
    });

    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "gaia",
      measuredOn: tui,
      target: managed,
      executionParity: strictPass()
    });
    expect(verdict.verdict).toBe("not-transferable");
    expect(verdict.transferable).toBe(false);
    expect(verdict.reasons).toEqual([
      'approvalMode differs: "tui" runs always, "managed" runs never.',
      'browserOriginPolicy differs: "tui" runs {"kind":"unrestricted"}, "managed" runs {"kind":"allowlist","origins":[]}.',
      verdict.reasons[2]
    ]);
    expect(verdict.reasons[2]).toContain("verifier differs");
    expect(verdict.reasons[2]).toContain('"isolationUnavailable":"block"');
    expect(verdict.reasons[2]).toContain('"isolationUnavailable":"abstain"');
  });

  it("reads the prompt and tool inventory hashes off the live composition rather than recomputing", () => {
    const shortPrompt = liveComposition({
      approvalMode: "never",
      // the hosted workspace/index.ts:330 — the managed default agent's prompt is one sentence.
      instructions: "Handle workspace requests for this organization.",
      toolNames: ["fixture_read"],
      surface: MANAGED_SURFACE,
      executionId: "managed-short-prompt"
    });
    const longPrompt = liveComposition({
      approvalMode: "never",
      instructions: "A".repeat(9_901),
      toolNames: ["fixture_read", "fixture_write"],
      surface: MANAGED_SURFACE,
      executionId: "managed-long-prompt"
    });

    const supplied = {
      browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" as const }),
      societyMode: knownSurfaceFact("off" as const),
      verifier: knownSurfaceFact({
        mode: "model-skeptic" as const,
        isolationUnavailable: "not-applicable" as const,
        implementationId: "fixture"
      }),
      maxTurns: knownSurfaceFact(24)
    };
    const left = surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
      attestation: shortPrompt,
      surfaceId: "managed",
      ...supplied
    });
    const right = surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
      attestation: longPrompt,
      surfaceId: "tui",
      ...supplied
    });

    expect(left.facts.promptHash).toEqual(
      knownSurfaceFact(
        shortPrompt.canonicality === "canonical" ? shortPrompt.composition.prompt.hash : ""
      )
    );
    const comparison = compareSurfaceParityAttestations(left, right);
    expect(comparison.divergences.map((divergence) => divergence.fact)).toEqual([
      "promptHash",
      "toolInventoryHash"
    ]);
  });

  it("refuses a society mode that contradicts a mounted delegate_to_society tool", () => {
    const observed = liveComposition({
      approvalMode: "never",
      instructions: "Delegate work to members.",
      toolNames: ["delegate_to_society", "fixture_read"],
      surface: MANAGED_SURFACE,
      executionId: "managed-society"
    });
    const supplied = {
      browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" as const }),
      verifier: knownSurfaceFact({
        mode: "none" as const,
        isolationUnavailable: "not-applicable" as const,
        implementationId: "none"
      }),
      maxTurns: knownSurfaceFact(24)
    };

    expect(
      surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
        attestation: observed,
        surfaceId: "managed",
        ...supplied
      }).facts.societyMode
    ).toEqual(knownSurfaceFact("delegate-tool"));

    expect(() =>
      surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
        attestation: observed,
        surfaceId: "managed",
        societyMode: knownSurfaceFact("off"),
        ...supplied
      })
    ).toThrow(/contradicts a mounted delegate_to_society tool/);

    // No delegate tool and no supplied mode must NOT be read as "off": the TUI routes society
    // outside the canonical controller (live-controller.ts:4132-4141), so tool-absence proves
    // nothing about whether this surface can run a society.
    const withoutDelegate = surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
      attestation: liveComposition({
        approvalMode: "always",
        instructions: "Solve the task.",
        toolNames: ["fixture_read"],
        surface: TUI_SURFACE,
        executionId: "tui-no-delegate"
      }),
      surfaceId: "tui",
      ...supplied
    });
    expect(withoutDelegate.facts.societyMode.known).toBe(false);
    expect(
      withoutDelegate.facts.societyMode.known ? "" : withoutDelegate.facts.societyMode.reason
    ).toContain("cannot distinguish society-off from host orchestration");
  });

  it("reports a non-canonical dispatch as five unobservable facts, quoting the bypass", () => {
    // Verbatim from omega/packages/cli/src/chat/tui/live-controller.ts:4132-4141.
    const bypassed = createNonCanonicalOmegaExecutionCompositionAttestation({
      executionId: "tui-society",
      surface: TUI_SURFACE,
      bypass: {
        kind: "direct-runtime",
        reason:
          "TUI society routing executes provider/member runtimes outside the canonical controller."
      }
    });
    const attestation = surfaceParityAttestationFromExecutionComposition({
      ...FIXTURE_NEW_FACTS,
      attestation: bypassed,
      surfaceId: "tui",
      browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" }),
      verifier: knownSurfaceFact({
        mode: "model-skeptic",
        isolationUnavailable: "not-applicable",
        implementationId: "chat-model-skeptic"
      }),
      maxTurns: knownSurfaceFact(Number.MAX_SAFE_INTEGER)
    });

    for (const fact of [
      "promptHash",
      "toolInventoryHash",
      "approvalMode",
      "sandboxClass",
      "memoryMode",
      "societyMode"
    ] as const) {
      expect(attestation.facts[fact].known).toBe(false);
    }
    expect(attestation.facts.maxTurns.known).toBe(true);
    expect(
      attestation.facts.promptHash.known ? "" : attestation.facts.promptHash.reason
    ).toContain(
      "direct-runtime: TUI society routing executes provider/member runtimes outside the canonical controller."
    );
  });
});

describe("verifier and turn-cap facts derived from real harness compositions", () => {
  it("separates the bench default, alpha block, and managed abstain postures", () => {
    const bench = createHarnessRuntimeComposition();
    const alpha = createAlphaParityRuntimeComposition();
    const managed = createHarnessRuntimeComposition({ profile: managedProfile() });

    // create-harness-agent.ts:131 — `options.profile ?? fullProfile()` is what a bench run gets.
    expect(bench.profile.id).toBe(fullProfile().id);

    expect(
      surfaceParityFactsFromHarnessComposition({
        profile: bench.profile,
        executedVerification: bench.provenance.executedVerification
      })
    ).toEqual({
      verifier: knownSurfaceFact({
        mode: "model-skeptic",
        isolationUnavailable: "not-applicable",
        implementationId: "not-applicable"
      }),
      maxTurns: knownSurfaceFact(10_000),
      societyMode: knownSurfaceFact("off")
    });

    expect(
      surfaceParityFactsFromHarnessComposition({
        profile: alpha.profile,
        executedVerification: alpha.provenance.executedVerification
      })
    ).toEqual({
      verifier: knownSurfaceFact({
        mode: "executed-spec",
        isolationUnavailable: "block",
        implementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
      }),
      maxTurns: knownSurfaceFact(Number.MAX_SAFE_INTEGER),
      societyMode: knownSurfaceFact("off")
    });

    expect(
      surfaceParityFactsFromHarnessComposition({
        profile: managed.profile,
        executedVerification: managed.provenance.executedVerification
      })
    ).toEqual({
      verifier: knownSurfaceFact({
        mode: "executed-spec",
        isolationUnavailable: "abstain",
        implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
      }),
      maxTurns: knownSurfaceFact(Number.MAX_SAFE_INTEGER),
      societyMode: knownSurfaceFact("off")
    });
  });

  it("refuses to call a bench number predictive of the alpha release composition", () => {
    const bench = createHarnessRuntimeComposition();
    const alpha = createAlphaParityRuntimeComposition();
    const shared = {
      promptHash: knownSurfaceFact("a".repeat(64)),
      toolInventoryHash: knownSurfaceFact("b".repeat(64)),
      approvalMode: knownSurfaceFact("never"),
      browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" as const }),
      sandboxRestrictions: FIXTURE_RESTRICTIONS,
      organPosture: knownSurfaceFact("flagship" as const),
      sandboxClass: knownSurfaceFact("runtime-sandbox-factory"),
      memoryMode: knownSurfaceFact("in-memory")
    };

    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "tb2",
      measuredOn: declared(
        { id: "bench", presentationMode: "jsonl/v1", transportMode: "in-process/v1" },
        {
          ...shared,
          ...surfaceParityFactsFromHarnessComposition({
            profile: bench.profile,
            executedVerification: bench.provenance.executedVerification
          })
        }
      ),
      target: declared(
        { id: "alpha-release", presentationMode: "ink-tui/v1", transportMode: "local-controller/v1" },
        {
          ...shared,
          ...surfaceParityFactsFromHarnessComposition({
            profile: alpha.profile,
            executedVerification: alpha.provenance.executedVerification
          })
        }
      ),
      executionParity: strictPass()
    });

    expect(verdict.verdict).toBe("not-transferable");
    expect(verdict.divergences.map((divergence) => divergence.fact)).toEqual([
      "verifier",
      "maxTurns"
    ]);
    expect(verdict.reasons).toContain(
      'maxTurns differs: "bench" runs 10000, "alpha-release" runs 9007199254740991.'
    );
    expect(verdict.comparison.permittedDifferences).toEqual([
      "presentationMode",
      "transportMode"
    ]);
  });
});

describe("the honest verdict helper", () => {
  const facts: SurfaceParityFacts = {
    promptHash: knownSurfaceFact("a".repeat(64)),
    toolInventoryHash: knownSurfaceFact("b".repeat(64)),
    approvalMode: knownSurfaceFact("never"),
    browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" }),
    sandboxRestrictions: FIXTURE_RESTRICTIONS,
    organPosture: knownSurfaceFact("flagship" as const),
    sandboxClass: knownSurfaceFact("runtime-sandbox-factory"),
    verifier: knownSurfaceFact({
      mode: "executed-spec",
      isolationUnavailable: "block",
      implementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
    }),
    memoryMode: knownSurfaceFact("in-memory"),
    societyMode: knownSurfaceFact("off"),
    maxTurns: knownSurfaceFact(24)
  };

  it("waives presentationMode and transportMode and nothing else", () => {
    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "swe-pro",
      measuredOn: declared(
        { id: "bench", presentationMode: "jsonl/v1", transportMode: "in-process/v1" },
        facts
      ),
      target: declared(
        { id: "chat", presentationMode: "web-stream/v1", transportMode: "sse/v1" },
        facts
      ),
      executionParity: strictPass()
    });

    expect(verdict.verdict).toBe("transferable");
    expect(verdict.transferable).toBe(true);
    expect(verdict.divergences).toEqual([]);
    expect(verdict.comparison.permittedDifferences).toEqual([
      "presentationMode",
      "transportMode"
    ]);
    expect(verdict.reasons).toEqual([
      'swe-pro measured on "bench" transfers to "chat": all 11 composition facts are known and equal ' +
        "on both surfaces; only presentationMode and transportMode differ."
    ]);
  });

  it("never calls a number transferable when a fact is unknown on either side", () => {
    const unknownReason =
      "the desktop shell forwards to the daemon and observes no tool inventory of its own";
    const target = declared(
      { id: "desktop", presentationMode: "electron/v1", transportMode: "http-proxy/v1" },
      { ...facts, toolInventoryHash: unknownSurfaceFact(unknownReason) }
    );
    const measuredOn = declared(
      { id: "bench", presentationMode: "jsonl/v1", transportMode: "in-process/v1" },
      facts
    );

    const forward = assessBenchmarkSurfaceTransfer({
      benchmarkId: "gaia",
      measuredOn,
      target,
      executionParity: strictPass()
    });
    expect(forward.verdict).toBe("not-transferable");
    expect(forward.divergences).toEqual([
      {
        fact: "toolInventoryHash",
        reason: "unknown_right",
        left: "b".repeat(64),
        right: `unknown(${unknownReason})`,
        // Neither surface declared this axis, so it is DRIFT and the unification gate would fail on
        // it. `declared` never removes a divergence — it only records that somebody decided.
        declared: false
      }
    ]);
    expect(forward.reasons[0]).toBe(
      'toolInventoryHash is not established on the target surface "desktop" ' +
        `(unknown(${unknownReason})), so "bench" (${"b".repeat(64)}) cannot be shown to predict it.`
    );

    // Symmetric: an unknown on the MEASURED surface is just as disqualifying.
    const reverse = assessBenchmarkSurfaceTransfer({
      benchmarkId: "gaia",
      measuredOn: target,
      target: measuredOn,
      executionParity: strictPass()
    });
    expect(reverse.verdict).toBe("not-transferable");
    expect(reverse.divergences[0]!.reason).toBe("unknown_left");

    // Unknown on BOTH sides is still not a match, even though the reasons are identical.
    const both = assessBenchmarkSurfaceTransfer({
      benchmarkId: "gaia",
      measuredOn: target,
      target: declared(
        { id: "desktop-b", presentationMode: "electron/v1", transportMode: "http-proxy/v1" },
        { ...facts, toolInventoryHash: unknownSurfaceFact(unknownReason) }
      ),
      executionParity: strictPass()
    });
    expect(both.verdict).toBe("not-transferable");
    expect(both.divergences[0]!.reason).toBe("unknown_both");
    expect(both.reasons[0]).toContain("is not established on either surface");
  });

  it("compares every one of the eleven audited facts", () => {
    const mutations: readonly [keyof SurfaceParityFacts, SurfaceParityFacts][] = [
      ["promptHash", { ...facts, promptHash: knownSurfaceFact("c".repeat(64)) }],
      ["toolInventoryHash", { ...facts, toolInventoryHash: knownSurfaceFact("d".repeat(64)) }],
      ["approvalMode", { ...facts, approvalMode: knownSurfaceFact("always") }],
      [
        "browserOriginPolicy",
        { ...facts, browserOriginPolicy: knownSurfaceFact({ kind: "allowlist", origins: [] }) }
      ],
      ["sandboxClass", { ...facts, sandboxClass: knownSurfaceFact("read-root-local") }],
      [
        "verifier",
        {
          ...facts,
          verifier: knownSurfaceFact({
            mode: "executed-spec",
            isolationUnavailable: "abstain",
            implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
          })
        }
      ],
      ["memoryMode", { ...facts, memoryMode: knownSurfaceFact("custom") }],
      ["societyMode", { ...facts, societyMode: knownSurfaceFact("delegate-tool") }],
      ["maxTurns", { ...facts, maxTurns: knownSurfaceFact(Number.MAX_SAFE_INTEGER) }]
    ];

    for (const [fact, mutated] of mutations) {
      const comparison = compareSurfaceParityAttestations(
        declared({ id: "a", presentationMode: "p", transportMode: "t" }, facts),
        declared({ id: "b", presentationMode: "p", transportMode: "t" }, mutated)
      );
      expect(comparison.divergences.map((divergence) => divergence.fact)).toEqual([fact]);
      expect(comparison.permittedDifferences).toEqual([]);
    }
  });

  it("rejects an ill-formed fact instead of silently comparing a guess", () => {
    expect(() =>
      createSurfaceParityAttestation({
        surface: { id: "x", presentationMode: "p", transportMode: "t" },
        facts: { ...facts, maxTurns: knownSurfaceFact(-1) }
      })
    ).toThrow(/maxTurns/);
    expect(() =>
      createSurfaceParityAttestation({
        surface: { id: "x", presentationMode: "p", transportMode: "t" },
        facts: { ...facts, societyMode: knownSurfaceFact("mesh" as never) }
      })
    ).toThrow(/societyMode/);
    expect(() => unknownSurfaceFact("")).toThrow(/unknown reason/);
  });
});

describe("the strict comparator is the authority, not the nine facts", () => {
  // An adversarial review produced FOUR false `transferable` verdicts when the gate ruled on the
  // nine surface facts alone. Each of these is one of them: the facts are equal, the compositions
  // are not, and the strict comparator is what catches it. A gate that can be fooled is worse than
  // no gate, because it launders a wrong number as a verified one.
  const identicalFacts = {
    promptHash: knownSurfaceFact("a".repeat(64)),
    toolInventoryHash: knownSurfaceFact("b".repeat(64)),
    approvalMode: knownSurfaceFact("never" as const),
    browserOriginPolicy: knownSurfaceFact({ kind: "unrestricted" as const }),
    sandboxRestrictions: FIXTURE_RESTRICTIONS,
    organPosture: knownSurfaceFact("flagship" as const),
    sandboxClass: knownSurfaceFact("runtime-sandbox-factory"),
    memoryMode: knownSurfaceFact("in-memory"),
    societyMode: knownSurfaceFact("off" as const),
    maxTurns: knownSurfaceFact(24),
    verifier: knownSurfaceFact({
      mode: "model-skeptic" as const,
      isolationUnavailable: "not-applicable" as const,
      implementationId: "not-applicable"
    })
  };
  const pair = () => ({
    measuredOn: declared({ id: "bench", presentationMode: "jsonl/v1", transportMode: "in-process/v1" }, identicalFacts),
    target: declared({ id: "managed", presentationMode: "sse/v1", transportMode: "http/v1" }, identicalFacts)
  });

  it.each([
    ["a swapped model provider", "model.providerId"],
    ["a sandbox that permits rm where the other denies it", "sandbox.identityHash"],
    ["a real tool replaced by a no-op stub with an identical schema", "tools.implementationHash"],
    ["a JSON clone standing in for a live attestation", "left_not_live"]
  ])("refuses transferability for %s even though all nine facts agree", (_label, path) => {
    const facts = compareSurfaceParityAttestations(pair().measuredOn, pair().target);
    expect(facts.parity).toBe(true); // the nine facts genuinely cannot see it

    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "tb2",
      ...pair(),
      executionParity: strictFail(path)
    });
    expect(verdict.transferable).toBe(false);
    expect(verdict.verdict).toBe("not-transferable");
    expect(verdict.reasons[0]).toContain("strict execution-composition comparison did not pass");
    expect(verdict.reasons[0]).toContain(path);
  });

  it("still requires the nine facts even when the strict comparison passes", () => {
    const { measuredOn } = pair();
    const target = declared(
      { id: "managed", presentationMode: "sse/v1", transportMode: "http/v1" },
      { ...identicalFacts, approvalMode: knownSurfaceFact("always" as const) }
    );
    const verdict = assessBenchmarkSurfaceTransfer({
      benchmarkId: "tb2", measuredOn, target, executionParity: strictPass()
    });
    expect(verdict.transferable).toBe(false);
    expect(verdict.divergences.map((d) => d.fact)).toContain("approvalMode");
  });
});
