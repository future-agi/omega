// The comparator's blind spot, closed.
//
// THE BUG THIS PINS: `composition.sandbox.kind` is the string `runtime-sandbox-factory` on the TUI —
// whose policy denies `rm sudo shutdown reboot mkfs dd` and the paths `.git .env .ssh secrets .omega`
// — and on managed, which denies nothing. MEASURED, not inferred
// (an rm probe driven on both surfaces): the victim file SURVIVES on the TUI
// (`Sandbox command is denied by policy: rm`) and is DELETED on managed (`exitCode 0`).
//
// `execution-parity.ts` is the AUTHORITY. Before these tests it reported those two sandboxes as
// equal, which means a benchmark number measured on one could be called predictive of a surface where
// the same task inverts. The first test below FAILS against the pre-change comparator.

import { describe, expect, it } from "vitest";

import {
  ProviderRegistry,
  ToolRegistry,
  createCanonicalAgentController,
  createSurfaceParityAttestation,
  knownSurfaceFact,
  unknownSurfaceFact,
  type ModelProvider,
  type OmegaExecutionCompositionSurface,
  type SurfaceParityAttestation,
  type SurfaceParityFacts,
  type SurfaceSandboxRestrictions
} from "@omega/core";
import { createCanonicalOmegaExecutionCompositionAttestation } from "@omega/core";

import { compareOmegaExecutionCompositionAttestations } from "./execution-parity.js";

const LOCAL: OmegaExecutionCompositionSurface = {
  surfaceName: "local-tui",
  presentationMode: "ink-tui/v1",
  transportMode: "local-controller/v1"
};
const MANAGED: OmegaExecutionCompositionSurface = {
  surfaceName: "managed-agent-goal",
  presentationMode: "managed-agent-events/v1",
  transportMode: "managed-task-driver/v1"
};

/** The TUI's real policy (`cli/src/chat/sandbox-policy.ts`). */
const TUI_RESTRICTIONS: SurfaceSandboxRestrictions = {
  commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"],
  forbiddenPaths: [".git", ".env", ".ssh", "secrets", ".omega"],
  inheritEnv: false,
  confineShell: "auto"
};

/** Managed's real posture (`managedSandboxRestrictions`): nothing is refused by name. */
const MANAGED_RESTRICTIONS: SurfaceSandboxRestrictions = {
  commandDenylist: [],
  forbiddenPaths: [],
  inheritEnv: false,
  confineShell: "off"
};

describe("the authority now sees what the composition identity cannot express", () => {
  it("CATCHES the rm inversion that both sides report as the same sandboxClass", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED);
    // The composition-level comparison passes: same controller, same runtime revision, same prompt,
    // same tools, same `sandbox.kind`. This is the state in which the blind spot bit.
    const withoutSurfaces = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
    });
    expect(withoutSurfaces.status).toBe("passed");
    expect(withoutSurfaces.surfaceFactsCompared).toBe(false);

    const withSurfaces = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED },
      leftSurface: surface("local-tui", LOCAL, { sandboxRestrictions: knownSurfaceFact(TUI_RESTRICTIONS) }),
      rightSurface: surface("managed-agent-goal", MANAGED, {
        sandboxRestrictions: knownSurfaceFact(MANAGED_RESTRICTIONS)
      })
    });

    expect(withSurfaces.surfaceFactsCompared).toBe(true);
    expect(withSurfaces.status).toBe("failed");
    expect(withSurfaces.parity).toBe(false);
    const violation = withSurfaces.violations.find(
      (entry) => entry.path === "surface.sandboxRestrictions"
    );
    expect(violation).toBeDefined();
    expect(violation?.code).toBe("surface_fact_mismatch");
    expect(violation?.left).toContain("rm");
    expect(violation?.right).toContain('"commandDenylist":[]');
  });

  it("keeps every pre-existing check unchanged: supplying surfaces can only ADD violations", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED, { instructions: "A different prompt." });
    const base = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
    });
    const withSurfaces = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED },
      leftSurface: surface("local-tui", LOCAL),
      rightSurface: surface("managed-agent-goal", MANAGED)
    });
    // Same prompt-hash violation, still reported, still first.
    expect(base.violations.length).toBeGreaterThan(0);
    for (const violation of base.violations) {
      expect(withSurfaces.violations).toContainEqual(violation);
    }
    expect(withSurfaces.violations.length).toBeGreaterThanOrEqual(base.violations.length);
  });

  it("treats an UNKNOWN fact as a refusal, never as a tie", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED);
    const unknownBoth = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED },
      leftSurface: surface("local-tui", LOCAL, {
        browserOriginPolicy: unknownSurfaceFact("the operator machine's browser was not observed")
      }),
      rightSurface: surface("managed-agent-goal", MANAGED, {
        browserOriginPolicy: unknownSurfaceFact("the host tool provider owns allowedOrigins")
      })
    });
    const violation = unknownBoth.violations.find(
      (entry) => entry.path === "surface.browserOriginPolicy"
    );
    expect(violation).toBeDefined();
    expect(violation?.left).toContain("unknown(");
    expect(violation?.right).toContain("unknown(");
  });

  it("CLASSIFIES a divergence both sides declared, and still refuses to waive it", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED);
    const rationale =
      "the TUI runs on a non-ephemeral operator machine and denies rm; managed runs in a disposable " +
      "workspace and denies nothing. Harmonising either way is a security regression.";
    const result = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED },
      leftSurface: surface(
        "local-tui",
        LOCAL,
        { sandboxRestrictions: knownSurfaceFact(TUI_RESTRICTIONS) },
        [{ axis: "sandboxRestrictions", rationale }]
      ),
      rightSurface: surface(
        "managed-agent-goal",
        MANAGED,
        { sandboxRestrictions: knownSurfaceFact(MANAGED_RESTRICTIONS) },
        [{ axis: "sandboxRestrictions", rationale }]
      )
    });

    const violation = result.violations.find(
      (entry) => entry.path === "surface.sandboxRestrictions"
    );
    expect(violation?.declared).toBe(true);
    expect(violation?.declaredRationale?.left).toBe(rationale);
    // A DECLARATION NEVER WAIVES. The comparator still fails; what changes is that the difference is
    // reported as a decision rather than as drift.
    expect(result.status).toBe("failed");
    expect(result.parity).toBe(false);
    expect(result.violations).toContainEqual(violation);
    expect(result.undeclaredViolations).not.toContainEqual(violation);
  });

  it("refuses a ONE-SIDED declaration, so the winning surface cannot excuse itself", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED);
    const result = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED },
      leftSurface: surface(
        "local-tui",
        LOCAL,
        { sandboxRestrictions: knownSurfaceFact(TUI_RESTRICTIONS) },
        [
          {
            axis: "sandboxRestrictions",
            rationale: "only this side wrote a rationale, which is not an agreement between surfaces."
          }
        ]
      ),
      rightSurface: surface("managed-agent-goal", MANAGED, {
        sandboxRestrictions: knownSurfaceFact(MANAGED_RESTRICTIONS)
      })
    });
    const violation = result.violations.find(
      (entry) => entry.path === "surface.sandboxRestrictions"
    );
    expect(violation?.declared).toBe(false);
    expect(result.undeclaredViolations).toContainEqual(violation);
  });

  it("compares restriction lists by CONTENT, so declaration order is never a divergence", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED);
    const result = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED },
      leftSurface: surface("local-tui", LOCAL, {
        sandboxRestrictions: knownSurfaceFact(TUI_RESTRICTIONS)
      }),
      rightSurface: surface("managed-agent-goal", MANAGED, {
        sandboxRestrictions: knownSurfaceFact({
          ...TUI_RESTRICTIONS,
          commandDenylist: ["dd", "mkfs", "reboot", "rm", "shutdown", "sudo"],
          forbiddenPaths: [".env", ".git", ".omega", ".ssh", "secrets"]
        })
      })
    });
    expect(
      result.violations.some((entry) => entry.path === "surface.sandboxRestrictions")
    ).toBe(false);
  });
});

function controller() {
  const provider: ModelProvider = {
    id: "fixture-model",
    supports: ["text"],
    async generate() {
      return { content: "fixture" };
    }
  };
  const tools = new ToolRegistry().register({
    name: "fixture_read",
    description: "Read a fixture.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: { mode: "never", reason: "Hermetic fixture." } },
    execute: () => ({ ok: true })
  });
  return createCanonicalAgentController({
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider),
      tools,
      maxTurns: 6,
      sandboxFactory: () => ({
        mode: "local",
        run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        readFile: async () => "",
        writeFile: async () => {},
        listFiles: async () => [],
        deleteFile: async () => {}
      })
    },
    organProfileId: "omega-organ-profile/surface-facts-test-v1",
    budgetMode: "unbounded"
  });
}

function attestation(
  executionId: string,
  surfaceDescriptor: OmegaExecutionCompositionSurface,
  options: { readonly instructions?: string } = {}
) {
  return createCanonicalOmegaExecutionCompositionAttestation({
    controller: controller(),
    agent: {
      id: "parity-agent",
      name: "Parity Agent",
      instructions: options.instructions ?? "Use the fixture and report the result.",
      model: "fixture-model",
      tools: ["fixture_read"]
    },
    mountedToolNames: ["fixture_read"],
    executionId,
    surface: surfaceDescriptor,
    modelRoute: { providerId: "fixture-model", route: "fixture" },
    memoryContext: { mode: "fixture", durability: "fixture" },
    societyDeclaration: { mode: "single-agent" },
    sandboxIdentity: { kind: "local", workspaceId: "fixture-workspace" },
    rsi: { enabled: false, state: { mode: "disabled" } }
  });
}

/** A surface attestation whose facts are all equal unless a test overrides one. */
function surface(
  id: string,
  descriptor: OmegaExecutionCompositionSurface,
  overrides: Partial<SurfaceParityFacts> = {},
  declaredDivergences?: readonly { readonly axis: string; readonly rationale: string }[]
): SurfaceParityAttestation {
  return createSurfaceParityAttestation({
    surface: {
      id,
      presentationMode: descriptor.presentationMode,
      transportMode: descriptor.transportMode
    },
    facts: {
      promptHash: knownSurfaceFact("a".repeat(64)),
      toolInventoryHash: knownSurfaceFact("b".repeat(64)),
      approvalMode: knownSurfaceFact("require-approval"),
      browserOriginPolicy: knownSurfaceFact({ kind: "no-browser" }),
      sandboxClass: knownSurfaceFact("runtime-sandbox-factory"),
      sandboxRestrictions: knownSurfaceFact(MANAGED_RESTRICTIONS),
      organPosture: knownSurfaceFact("flagship"),
      verifier: knownSurfaceFact({
        mode: "model-skeptic",
        isolationUnavailable: "not-applicable",
        implementationId: "fixture-verifier/v1"
      }),
      memoryMode: knownSurfaceFact("in-memory"),
      societyMode: knownSurfaceFact("off"),
      maxTurns: knownSurfaceFact(6),
      ...overrides
    },
    ...(declaredDivergences !== undefined ? { declaredDivergences } : {})
  });
}
