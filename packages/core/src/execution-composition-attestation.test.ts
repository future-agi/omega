import { describe, expect, it } from "vitest";

import { createCanonicalAgentController } from "./canonical-agent-controller.js";
import {
  OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL,
  assertLiveOmegaExecutionCompositionAttestation,
  assertOmegaExecutionCompositionAttestation,
  createCanonicalOmegaExecutionCompositionAttestation,
  createNonCanonicalOmegaExecutionCompositionAttestation,
  isLiveOmegaExecutionCompositionAttestation,
  omegaExecutionCompositionAttestationToJson,
  parseOmegaExecutionCompositionAttestationJson
} from "./execution-composition-attestation.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider } from "./types.js";

const LOCAL_SURFACE = {
  surfaceName: "fixture-local",
  presentationMode: "fixture-presentation/v1",
  transportMode: "fixture-transport/v1"
} as const;

function fixtureController() {
  const provider: ModelProvider = {
    id: "fixture-model",
    supports: ["text"],
    async generate() {
      return { content: "fixture response" };
    }
  };
  const tools = new ToolRegistry().register({
    name: "fixture_read",
    description: "Read a deterministic fixture.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false
    },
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
      sandboxFactory: () => ({
        mode: "local",
        run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        readFile: async () => "",
        writeFile: async () => {},
        listFiles: async () => [],
        deleteFile: async () => {}
      })
    },
    organProfileId: "omega-organ-profile/execution-composition-test-v1",
    budgetMode: "unbounded"
  });
}

function fixtureAgent(instructions = "Use the fixture tool and report what you observed."): AgentSpec {
  return {
    id: "execution-composition-test",
    name: "Execution Composition Test",
    instructions,
    model: "fixture-model",
    tools: ["fixture_read"]
  };
}

describe("execution composition attestation", () => {
  it("derives and seals the live controller, runtime, prompt, tool, provider, and surface state", () => {
    const controller = fixtureController();
    const attestation = createCanonicalOmegaExecutionCompositionAttestation({
      controller,
      agent: fixtureAgent(),
      mountedToolNames: ["fixture_read"],
      executionId: "execution-1",
      surface: LOCAL_SURFACE,
      modelRoute: {
        providerId: "fixture-model",
        retryPolicy: { maxRetries: 3 }
      },
      memoryContext: {
        mode: "in-memory",
        durability: "none",
        workspaceId: "workspace-1"
      },
      societyDeclaration: {
        mode: "single-agent",
        delegateToolMounted: false
      },
      sandboxIdentity: {
        kind: "local",
        workspaceId: "workspace-1"
      },
      rsi: {
        enabled: true,
        state: { revision: "rsi-state-1" }
      }
    });

    expect(attestation).toMatchObject({
      protocol: OMEGA_EXECUTION_COMPOSITION_ATTESTATION_PROTOCOL,
      evidenceClass: "execution-composition",
      canonicality: "canonical",
      executionId: "execution-1",
      observedAtStage: "pre-dispatch",
      surface: LOCAL_SURFACE,
      composition: {
        controller: {
          protocol: controller.receipt.protocol,
          version: controller.receipt.version,
          fingerprint: controller.receipt.fingerprint
        },
        runtime: {
          engine: "OmegaRuntime",
          version: "omega-runtime/v1",
          implementationRevision: expect.stringMatching(/^[a-f0-9]{64}$/)
        },
        tools: {
          count: 1,
          inventoryHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          implementationHash: expect.stringMatching(/^[a-f0-9]{64}$/)
        },
        model: {
          agentModel: "fixture-model",
          providerId: "fixture-model",
          providerImplementationRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
          routeConfigHash: expect.stringMatching(/^[a-f0-9]{64}$/)
        },
        rsi: {
          enabled: true,
          stateHash: expect.stringMatching(/^[a-f0-9]{64}$/)
        }
      },
      compositionFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      attestationFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(Object.isFrozen(attestation)).toBe(true);
    expect(Object.isFrozen(attestation.composition)).toBe(true);
    expect(Object.isFrozen(attestation.composition.model)).toBe(true);
    expect(Object.isFrozen(attestation.surface)).toBe(true);
    expect(isLiveOmegaExecutionCompositionAttestation(attestation)).toBe(true);
    const archive = parseOmegaExecutionCompositionAttestationJson(
      omegaExecutionCompositionAttestationToJson(attestation)
    );
    expect(archive).toEqual(attestation);
    expect(isLiveOmegaExecutionCompositionAttestation(archive)).toBe(false);
    expect(() =>
      assertLiveOmegaExecutionCompositionAttestation(archive)
    ).toThrow(/not a live process-issued observation/);
    expect(JSON.stringify(attestation)).not.toMatch(/alpha|benchmark|receipt/i);
  });

  it("fails closed when declared tools differ from the live dispatch or observed data carries secrets", () => {
    const controller = fixtureController();
    const base = {
      controller,
      agent: fixtureAgent(),
      executionId: "execution-2",
      surface: LOCAL_SURFACE,
      memoryContext: { mode: "in-memory" },
      societyDeclaration: { mode: "single-agent" },
      sandboxIdentity: { kind: "local" },
      rsi: { enabled: false, state: { mode: "disabled" } }
    } as const;

    expect(() => createCanonicalOmegaExecutionCompositionAttestation({
      ...base,
      mountedToolNames: [],
      modelRoute: { providerId: "fixture-model" }
    })).toThrow(/must exactly match/);
    expect(() => createCanonicalOmegaExecutionCompositionAttestation({
      ...base,
      mountedToolNames: ["fixture_read"],
      modelRoute: { apiKey: "must-not-enter-evidence" }
    })).toThrow(/secret-bearing key/);
  });

  it("rejects tampering and labels direct runtime bypasses without a parity composition", () => {
    const direct = createNonCanonicalOmegaExecutionCompositionAttestation({
      executionId: "execution-direct",
      surface: LOCAL_SURFACE,
      bypass: {
        kind: "direct-runtime",
        reason: "Fixture bypasses the canonical controller."
      }
    });

    expect(direct).toMatchObject({
      canonicality: "non-canonical",
      bypass: { kind: "direct-runtime" }
    });
    expect("composition" in direct).toBe(false);
    expect("compositionFingerprint" in direct).toBe(false);

    const tampered = {
      ...direct,
      bypass: { ...direct.bypass, reason: "changed after sealing" }
    };
    expect(() => assertOmegaExecutionCompositionAttestation(tampered)).toThrow(
      /attestation fingerprint mismatch/
    );
  });

  it("rejects malformed nested composition evidence before accepting its seal", () => {
    const controller = fixtureController();
    const attestation = createCanonicalOmegaExecutionCompositionAttestation({
      controller,
      agent: fixtureAgent(),
      mountedToolNames: ["fixture_read"],
      executionId: "execution-malformed",
      surface: LOCAL_SURFACE,
      modelRoute: { providerId: "fixture-model" },
      memoryContext: { mode: "in-memory" },
      societyDeclaration: { mode: "single-agent" },
      sandboxIdentity: { kind: "local" },
      rsi: { enabled: false, state: { mode: "disabled" } }
    });

    expect(() => assertOmegaExecutionCompositionAttestation({
      ...attestation,
      composition: null
    } as never)).toThrow(/plain object/);
  });
});
