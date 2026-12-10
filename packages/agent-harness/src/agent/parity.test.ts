import { describe, expect, it } from "vitest";
import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE,
  createCanonicalAgentController,
  type ModelProvider
} from "@omega/core";
import {
  OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY,
  OMEGA_AGENT_COMPOSITION_EXECUTION_MODE,
  OmegaAgentCompositionError,
  assertOmegaAgentCompositionMode,
  canonicalizeOmegaAgentCompositionJson,
  compareOmegaAgentCompositionReferences,
  createOmegaAgentCompositionReference,
  createOmegaAgentCompositionReferenceFromCanonicalControllerReceipt,
  hashOmegaAgentCompositionJson,
  hashOmegaAgentCompositionSet,
  hashOmegaAgentCompositionToolInventory,
  normalizeOmegaAgentCompositionSet,
  omegaAgentCompositionReferenceToJson,
  parseOmegaAgentCompositionReference,
  parseOmegaAgentCompositionReferenceJson,
  type OmegaAgentCompositionErrorCode,
  type OmegaAgentCompositionReference,
  type OmegaAgentCompositionReferenceInput
} from "./parity.js";
import {
  OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION,
  createAlphaParityRuntimeComposition
} from "./runtime-composition.js";

const promptHash = hashOmegaAgentCompositionJson({ prompt: "product prompt identity" });

function referenceInput(
  overrides: Partial<OmegaAgentCompositionReferenceInput> = {}
): OmegaAgentCompositionReferenceInput {
  return {
    controller: {
      protocol: "omega-controller/v1",
      buildId: "omega-controller-build/v1",
      capabilities: [OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.adversarialVerification]
    },
    turnSemantics: {
      schema: "omega-turns/v1",
      config: { maxTurns: 42, toolConcurrency: 4 }
    },
    delegation: {
      mechanismId: "omega-single-relay/v1",
      config: { maxDepth: 1, ownership: "controller" }
    },
    organProfile: {
      profileId: "full",
      resolvedOrgans: [
        { id: "context-manager", config: { metacognition: true } },
        { id: "adversarial-verify", config: { maxRetries: 1 } }
      ]
    },
    policy: {
      schema: "omega-agent-policy/v4",
      document: { filesystem: "workspace", approvals: "on-request" }
    },
    evidenceIdentityScheme: "omega-evidence-content-id/v1",
    executionMode: OMEGA_AGENT_COMPOSITION_EXECUTION_MODE,
    benchmarkSide: {
      decomposition: false,
      adversarialVerification: false,
      proofSearch: false
    },
    surface: {
      surfaceName: "product",
      promptHash,
      toolInventory: [
        "shell",
        { name: "read-file", contractHash: hashOmegaAgentCompositionJson({ input: "path" }) }
      ],
      sandboxId: "product-sandbox/v1",
      approvalMode: "auto-approve",
      durabilityBackend: "ephemeral/v1",
      rsiEnabled: false
    },
    ...overrides
  };
}

function expectCompositionError(run: () => unknown, code: OmegaAgentCompositionErrorCode): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(OmegaAgentCompositionError);
  expect(thrown).toMatchObject({ code });
}

function mutableReference(reference: OmegaAgentCompositionReference): Record<string, unknown> {
  return JSON.parse(omegaAgentCompositionReferenceToJson(reference)) as Record<string, unknown>;
}

describe("omega agent composition reference", () => {
  function referenceFromReceipt(controllerReceipt: ReturnType<typeof createCanonicalAgentController>["receipt"]) {
    const { delegation, policy, evidenceIdentityScheme, surface } = referenceInput();
    return createOmegaAgentCompositionReferenceFromCanonicalControllerReceipt({
      controllerReceipt, controllerCapabilities: [], resolvedOrgans: [],
      delegation, policy, evidenceIdentityScheme, surface
    });
  }

  it.each([-1, NaN, Infinity, -Infinity, "600000", null])("rejects invalid receipt retry budget %s", (budget) => {
    const receipt = createCanonicalAgentController({ organProfileId: "test", budgetMode: "bounded" }).receipt;
    const tampered = { ...receipt, identity: { ...receipt.identity,
      transportPolicy: { ...receipt.identity.transportPolicy, totalRetryBudgetMs: budget } } };
    expect(() => referenceFromReceipt(tampered as typeof receipt)).toThrowError(expect.objectContaining({
      code: "invalid_reference", path: "canonicalControllerReferenceInput.controllerReceipt.identity.transportPolicy.totalRetryBudgetMs"
    }));
  });

  it("binds retry budgets to both controller and composition fingerprints", () => {
    const controllers = [1000, 2000].map((totalRetryBudgetMs) => createCanonicalAgentController({
      organProfileId: "test", budgetMode: "bounded",
      transportPolicy: { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 20_000, totalRetryBudgetMs }
    }));
    expect(controllers[0]!.receipt.fingerprint).not.toBe(controllers[1]!.receipt.fingerprint);
    const references = controllers.map(({ receipt }) => referenceFromReceipt(receipt));
    expect(references[0]!.compositionFingerprint).not.toBe(references[1]!.compositionFingerprint);
    const receipt = controllers[0]!.receipt;
    expectCompositionError(() => referenceFromReceipt({ ...receipt, identity: { ...receipt.identity,
      transportPolicy: { ...receipt.identity.transportPolicy, totalRetryBudgetMs: 2000 } } }), "fingerprint_mismatch");
  });
  it("normalizes static composition deterministically without manufacturing run evidence", () => {
    const first = createOmegaAgentCompositionReference(referenceInput({
      controller: {
        protocol: "omega-controller/v1",
        buildId: "omega-controller-build/v1",
        capabilities: [
          OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.adversarialVerification,
          OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.adversarialVerification
        ]
      },
      organProfile: {
        profileId: "full",
        resolvedOrgans: [
          { id: "adversarial-verify", config: { maxRetries: 1 } },
          { id: "context-manager", config: { metacognition: true } },
          { id: "adversarial-verify", config: { maxRetries: 1 } }
        ]
      }
    }));
    const second = createOmegaAgentCompositionReference(referenceInput());

    expect(first.compositionFingerprint).toBe(second.compositionFingerprint);
    expect(first.composition.controller.capabilities).toEqual([
      OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.adversarialVerification
    ]);
    expect(Object.keys(first).sort()).toEqual([
      "composition",
      "compositionFingerprint",
      "protocol",
      "surface"
    ]);
    expect(Object.keys(first)).not.toContain("run");
    expect(Object.keys(first)).not.toContain("verifier");
    expect(Object.keys(first)).not.toContain("receipt");
  });

  it("separates static surface declarations from the composition fingerprint", () => {
    const product = createOmegaAgentCompositionReference(referenceInput());
    const benchmark = createOmegaAgentCompositionReference(referenceInput({
      surface: {
        surfaceName: "benchmark",
        promptHash: hashOmegaAgentCompositionJson({ prompt: "benchmark prompt" }),
        toolInventory: ["shell"],
        sandboxId: "benchmark-sandbox/v1",
        approvalMode: "deny",
        durabilityBackend: "durable/v1",
        rsiEnabled: true
      }
    }));
    const comparison = compareOmegaAgentCompositionReferences(product, benchmark);

    expect(product.compositionFingerprint).toBe(benchmark.compositionFingerprint);
    expect(comparison).toMatchObject({
      classification: "same-composition",
      sameComposition: true,
      compositionFingerprintMatch: true
    });
    expect(comparison.surfaceDifferences.map((difference) => difference.field)).toEqual(expect.arrayContaining([
      "surfaceName",
      "promptHash",
      "toolInventoryHash",
      "sandboxId",
      "approvalMode",
      "durabilityBackend",
      "rsiEnabled"
    ]));
  });

  it("uses canonical JSON and set hashes for static identity", () => {
    expect(canonicalizeOmegaAgentCompositionJson({ b: [2, { z: false, a: null }], a: "x" }))
      .toBe('{"a":"x","b":[2,{"a":null,"z":false}]}');
    expect(normalizeOmegaAgentCompositionSet([{ b: 2, a: 1 }, { a: 1, b: 2 }, "z"]))
      .toEqual(["z", { a: 1, b: 2 }]);
    expect(hashOmegaAgentCompositionSet([{ b: 2, a: 1 }, "z"]))
      .toBe(hashOmegaAgentCompositionSet(["z", { a: 1, b: 2 }, { a: 1, b: 2 }]));
    expect(hashOmegaAgentCompositionToolInventory(["shell", { name: "read-file" }]))
      .toBe(hashOmegaAgentCompositionToolInventory([{ name: "read-file" }, "shell"]));
  });

  it("rejects invalid static values and bypassed topology declarations", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectCompositionError(() => canonicalizeOmegaAgentCompositionJson(cyclic), "invalid_canonical_json");
    expectCompositionError(() => createOmegaAgentCompositionReference({
      ...referenceInput(),
      surface: { ...referenceInput().surface, rsiEnabled: undefined }
    } as unknown as OmegaAgentCompositionReferenceInput), "unknown_identity_value");
    expectCompositionError(() => createOmegaAgentCompositionReference({
      ...referenceInput(),
      executionMode: { bridge: "alternate", relay: "single", replay: "none" }
    }), "alternate_bridge");
    expectCompositionError(() => assertOmegaAgentCompositionMode({
      executionMode: OMEGA_AGENT_COMPOSITION_EXECUTION_MODE,
      controllerCapabilities: [],
      benchmarkSide: { decomposition: false, adversarialVerification: true, proofSearch: false }
    }), "benchmark_capability_not_shared");
  });

  it("roundtrips and fail-closes static references", () => {
    const reference = createOmegaAgentCompositionReference(referenceInput());
    const json = omegaAgentCompositionReferenceToJson(reference);
    expect(parseOmegaAgentCompositionReferenceJson(json)).toEqual(reference);
    expect(omegaAgentCompositionReferenceToJson(parseOmegaAgentCompositionReference(reference))).toBe(json);

    const missing = mutableReference(reference);
    delete missing.compositionFingerprint;
    expectCompositionError(() => parseOmegaAgentCompositionReference(missing), "fingerprint_emission_failed");

    const tampered = mutableReference(reference);
    const composition = tampered.composition as Record<string, unknown>;
    const controller = composition.controller as Record<string, unknown>;
    controller.buildId = "tampered";
    expectCompositionError(() => parseOmegaAgentCompositionReference(tampered), "fingerprint_mismatch");

    const unknown = mutableReference(reference);
    (unknown.composition as Record<string, unknown>).credentials = "forbidden";
    expectCompositionError(() => parseOmegaAgentCompositionReference(unknown), "unknown_identity_field");

    const wrongProtocol = mutableReference(reference);
    wrongProtocol.protocol = "omega-agent-composition-reference/v2";
    expectCompositionError(() => parseOmegaAgentCompositionReference(wrongProtocol), "unsupported_protocol");
  });

  it.each([undefined, 0, 600_000])("round-trips a canonical controller retry budget of %s", (totalRetryBudgetMs) => {
    const composition = createAlphaParityRuntimeComposition();
    const provider: ModelProvider = {
      id: "static-reference-test-provider",
      supports: ["text"],
      async generate() {
        throw new Error("Static composition construction must not call the model.");
      }
    };
    const runtimeOrgans = composition.buildOrgans({ provider, env: {} });
    const resolvedRuntime = composition.createResolvedRuntimeManifest({
      runtimeOrgans,
      approvalMode: "require-approval",
      riskThreshold: "high",
      memoryMode: "in-memory",
      durability: "none",
      sandboxKind: "runtime-sandbox-factory",
      policyMode: "none",
      budgetMode: OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
    });
    const controller = createCanonicalAgentController({
      runtimeOptions: {
        ...runtimeOrgans,
        maxTurns: composition.maxTurns,
        toolConcurrency: composition.toolConcurrency,
        approveTool: async () => ({ approved: true })
      },
      organProfileId: composition.profile.id,
      budgetMode: OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE,
      approvalMode: "require-approval",
      transportPolicy: { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 20_000,
        ...(totalRetryBudgetMs === undefined ? {} : { totalRetryBudgetMs }) },
      resolvedRuntime
    });
    const reference = createOmegaAgentCompositionReferenceFromCanonicalControllerReceipt({
      controllerReceipt: controller.receipt,
      controllerCapabilities: [OMEGA_AGENT_COMPOSITION_CONTROLLER_CAPABILITY.adversarialVerification],
      resolvedOrgans: [{ id: "adversarial-verify", config: { maxRetries: 3 } }],
      delegation: { mechanismId: "omega-delegation/disabled/v1", config: { enabled: false } },
      policy: { schema: "omega-agent-policy/v4", document: { mode: "alpha" } },
      evidenceIdentityScheme: "omega-evidence-content-id/v1",
      surface: {
        surfaceName: "static-controller-reference",
        promptHash,
        toolInventory: [],
        sandboxId: "runtime-sandbox-factory",
        approvalMode: "require-approval",
        durabilityBackend: "none",
        rsiEnabled: false
      }
    });

    const { scheduling, budgetMode, transportPolicy, resolvedRuntime: manifest } = controller.receipt.identity;
    expect(reference.composition.turnSemantics.configHash).toBe(hashOmegaAgentCompositionJson({
      scheduling, budgetMode, transportPolicy, resolvedRuntime: manifest
    }));
    expect(parseOmegaAgentCompositionReferenceJson(omegaAgentCompositionReferenceToJson(reference))).toEqual(reference);
    expect(controller.receipt.identity.transportPolicy.totalRetryBudgetMs).toBe(totalRetryBudgetMs);
    expect(reference.composition.organProfile.profileId).toBe("alpha-parity-v1");
    expect(reference.compositionFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(omegaAgentCompositionReferenceToJson(reference)).not.toContain(controller.receipt.fingerprint);
    expect(reference.composition.policy.documentHash).toBeDefined();
    expect(OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION).toContain("docker");
  });
});
