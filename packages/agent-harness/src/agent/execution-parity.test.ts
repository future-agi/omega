import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  createCanonicalAgentController,
  createCanonicalOmegaExecutionCompositionAttestation,
  createNonCanonicalOmegaExecutionCompositionAttestation,
  ProviderRegistry,
  ToolRegistry,
  type CanonicalOmegaExecutionCompositionAttestation,
  type ModelProvider,
  type OmegaExecutionCompositionSurface
} from "@omega/core";
import {
  OmegaExecutionCompositionParityError,
  assertOmegaExecutionCompositionParity,
  compareOmegaExecutionCompositionAttestations
} from "./execution-parity.js";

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

function controller(maxTurns = 6) {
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
    annotations: {
      readOnly: true,
      approval: { mode: "never", reason: "Hermetic fixture." }
    },
    execute: () => ({ ok: true })
  });
  return createCanonicalAgentController({
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider),
      tools,
      maxTurns,
      sandboxFactory: () => ({
        mode: "local",
        run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        readFile: async () => "",
        writeFile: async () => {},
        listFiles: async () => [],
        deleteFile: async () => {}
      })
    },
    organProfileId: "omega-organ-profile/execution-parity-test-v1",
    budgetMode: "unbounded"
  });
}

function attestation(
  executionId: string,
  surface: OmegaExecutionCompositionSurface,
  options: { readonly instructions?: string; readonly maxTurns?: number } = {}
) {
  return createCanonicalOmegaExecutionCompositionAttestation({
    controller: controller(options.maxTurns),
    agent: {
      id: "parity-agent",
      name: "Parity Agent",
      instructions: options.instructions ?? "Use the fixture and report the result.",
      model: "fixture-model",
      tools: ["fixture_read"]
    },
    mountedToolNames: ["fixture_read"],
    executionId,
    surface,
    modelRoute: { providerId: "fixture-model", route: "fixture" },
    memoryContext: { mode: "fixture", durability: "fixture" },
    societyDeclaration: { mode: "single-agent" },
    sandboxIdentity: { kind: "local", workspaceId: "fixture-workspace" },
    rsi: { enabled: false, state: { mode: "disabled" } }
  });
}

describe("execution composition parity gate", () => {
  it("allows only the exact predeclared presentation and transport pair", () => {
    const left = attestation("left-execution", LOCAL);
    const right = attestation("right-execution", MANAGED);
    const result = assertOmegaExecutionCompositionParity({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
    });

    expect(result).toMatchObject({
      status: "passed",
      parity: true,
      leftExecutionId: "left-execution",
      rightExecutionId: "right-execution",
      allowedDifference: { presentation: true, transport: true },
      violations: []
    });

    const wrongPolicy = compareOmegaExecutionCompositionAttestations({
      left,
      right,
      allowedSurfaceDifference: { left: LOCAL, right: LOCAL }
    });
    expect(wrongPolicy.status).toBe("failed");
    expect(wrongPolicy.violations.map((violation) => violation.code)).toContain(
      "right_surface_mismatch"
    );
  });

  it("rejects hash-consistent clones and parsed archives as non-live evidence", () => {
    const liveLeft = attestation("left-live", LOCAL);
    const liveRight = attestation("right-live", MANAGED);
    const clonedLeft = structuredClone(liveLeft);
    const clonedRight = JSON.parse(JSON.stringify(liveRight)) as typeof liveRight;

    for (const [left, right, expectedCode] of [
      [clonedLeft, liveRight, "left_not_live"],
      [liveLeft, clonedRight, "right_not_live"],
      [clonedLeft, clonedRight, "left_not_live"]
    ] as const) {
      const result = compareOmegaExecutionCompositionAttestations({
        left,
        right,
        allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
      });
      expect(result.parity).toBe(false);
      expect(result.trustClass).toBe("process-local-diagnostic");
      expect(result.violations.map((violation) => violation.code)).toContain(
        expectedCode
      );
    }
  });

  it("fails on controller, runtime, or any remaining composition mismatch", () => {
    const baseline = attestation("baseline", LOCAL);
    const controllerMismatch = attestation("controller-mismatch", MANAGED, { maxTurns: 7 });
    const promptMismatch = attestation("prompt-mismatch", MANAGED, {
      instructions: "A different effective system prompt."
    });
    const runtimeMismatch = withRuntimeRevision(
      attestation("runtime-mismatch", MANAGED),
      "f".repeat(64)
    );

    expect(compareOmegaExecutionCompositionAttestations({
      left: baseline,
      right: controllerMismatch,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
    }).violations.map((violation) => violation.code)).toContain("controller_mismatch");

    expect(compareOmegaExecutionCompositionAttestations({
      left: baseline,
      right: promptMismatch,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
    }).violations).toContainEqual(expect.objectContaining({
      code: "composition_mismatch",
      path: "composition.prompt.hash"
    }));

    expect(compareOmegaExecutionCompositionAttestations({
      left: baseline,
      right: runtimeMismatch,
      allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
    }).violations.map((violation) => violation.code)).toContain("runtime_mismatch");
  });

  it("rejects command-plan and direct-runtime bypasses regardless of the surface policy", () => {
    const canonical = attestation("canonical", LOCAL);
    const commandPlan = createNonCanonicalOmegaExecutionCompositionAttestation({
      executionId: "command-plan",
      surface: MANAGED,
      bypass: { kind: "command-plan", reason: "Fixture command plan." }
    });
    const direct = createNonCanonicalOmegaExecutionCompositionAttestation({
      executionId: "direct",
      surface: MANAGED,
      bypass: { kind: "direct-runtime", reason: "Fixture direct runtime." }
    });

    for (const right of [commandPlan, direct]) {
      const input = {
        left: canonical,
        right,
        allowedSurfaceDifference: { left: LOCAL, right: MANAGED }
      };
      const result = compareOmegaExecutionCompositionAttestations(input);
      expect(result.parity).toBe(false);
      expect(result.violations.map((violation) => violation.code)).toContain(
        "right_non_canonical"
      );
      expect(() => assertOmegaExecutionCompositionParity(input)).toThrow(
        OmegaExecutionCompositionParityError
      );
    }
  });
});

function withRuntimeRevision(
  source: CanonicalOmegaExecutionCompositionAttestation,
  implementationRevision: string
): CanonicalOmegaExecutionCompositionAttestation {
  const composition = {
    ...source.composition,
    runtime: {
      ...source.composition.runtime,
      implementationRevision
    }
  };
  const compositionFingerprint = sha256({
    protocol: source.protocol,
    composition
  });
  const body = {
    protocol: source.protocol,
    evidenceClass: source.evidenceClass,
    canonicality: source.canonicality,
    executionId: source.executionId,
    observedAtStage: source.observedAtStage,
    composition,
    compositionFingerprint,
    surface: source.surface
  };
  return {
    ...body,
    attestationFingerprint: sha256(body)
  };
}

function sha256(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(sortJson(value)), "utf8")
    .digest("hex");
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sortJson(child)])
  );
}
