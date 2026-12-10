// The ONE attestor, in core.
//
// It lives here so the managed executor — built in this package, below `@omega/agent-harness` — can
// reach it. These tests pin the properties every surface now inherits from sharing it, and the two
// that a surface must never be able to talk its way out of.

import { describe, expect, it } from "vitest";

import { ProviderRegistry, ToolRegistry } from "./index.js";
import { createCanonicalAgentController } from "./canonical-agent-controller.js";
import { attestOmegaSurface, type OmegaSurfaceDeclaration } from "./surface-declaration.js";
import { knownSurfaceFact, unknownSurfaceFact } from "./surface-parity-attestation.js";
import type { CanonicalAgentController, ModelProvider } from "./index.js";

const SURFACE = {
  surfaceName: "fixture-surface",
  presentationMode: "fixture-presentation/v1",
  transportMode: "fixture-transport/v1"
} as const;

describe("attestOmegaSurface", () => {
  it("seals a live composition and projects all eleven facts", () => {
    const result = attestOmegaSurface({
      declaration: declaration(),
      composition: composition(controller())
    });

    expect(result.executionComposition).toBeDefined();
    expect(result.attestation.source).toMatchObject({
      kind: "execution-composition",
      canonicality: "canonical"
    });
    expect(result.attestation.facts.promptHash.known).toBe(true);
    expect(result.attestation.facts.sandboxRestrictions).toEqual(
      knownSurfaceFact({
        commandDenylist: [],
        forbiddenPaths: [],
        inheritEnv: false,
        confineShell: "off"
      })
    );
    expect(result.attestation.facts.maxTurns).toEqual(knownSurfaceFact(6));
  });

  it("DEGRADES instead of throwing when the composition cannot be sealed", () => {
    // Assembly must not change what a surface DOES. A bookkeeping failure cannot be allowed to refuse
    // a runnable — but it also cannot be allowed to produce a fact nobody established.
    const broken = controller();
    const result = attestOmegaSurface({
      declaration: declaration(),
      composition: {
        ...composition(broken),
        // The agent's declared inventory no longer matches what is mounted, which the composition
        // constructor refuses.
        mountedToolNames: ["fixture_read", "not_mounted"]
      }
    });

    expect(result.executionComposition).toBeUndefined();
    expect(result.attestation.source).toEqual({ kind: "declared" });
    for (const fact of ["promptHash", "toolInventoryHash", "approvalMode", "sandboxClass", "memoryMode"] as const) {
      expect(result.attestation.facts[fact].known).toBe(false);
    }
    // The six the surface established WITHOUT the controller survive: they are still true.
    expect(result.attestation.facts.maxTurns).toEqual(knownSurfaceFact(6));
    expect(result.attestation.facts.organPosture).toEqual(knownSurfaceFact("flagship"));
    expect(result.attestation.facts.sandboxRestrictions.known).toBe(true);
  });

  it("NEVER produces an attestation without producing it — there is no opt-out path", () => {
    // Invariant 1 made structural: the return type has no optional attestation, so a surface cannot
    // be assembled into a measurable state and then forget to measure.
    const result = attestOmegaSurface({
      declaration: declaration(),
      composition: composition(controller())
    });
    expect(result.attestation.protocol).toBe("omega-surface-parity-attestation/v1");
  });

  it("lets a mounted delegate_to_society tool OVERRULE a surface that declared society off", () => {
    const result = attestOmegaSurface({
      declaration: { ...declaration(), societyMode: knownSurfaceFact("off") },
      composition: composition(controllerWithDelegateTool(), {
        mountedToolNames: ["delegate_to_society", "fixture_read"]
      })
    });
    expect(result.attestation.facts.societyMode).toEqual(knownSurfaceFact("delegate-tool"));
  });

  it("keeps an UNKNOWN fact unknown rather than defaulting it", () => {
    const reason = "the host tool provider owns allowedOrigins and this layer cannot read it";
    const result = attestOmegaSurface({
      declaration: {
        ...declaration(),
        browserOriginPolicy: unknownSurfaceFact(reason)
      },
      composition: composition(controller())
    });
    expect(result.attestation.facts.browserOriginPolicy).toEqual({ known: false, reason });
  });

  it("carries a restricted browser origin policy as counts and a flag, and refuses a malformed one", () => {
    const restricted = { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 2, ipLiteralsBlocked: true } as const;
    const result = attestOmegaSurface({
      declaration: { ...declaration(), browserOriginPolicy: knownSurfaceFact(restricted) },
      composition: composition(controller())
    });
    expect(result.attestation.facts.browserOriginPolicy).toEqual({ known: true, value: restricted });
    for (const bad of [
      { kind: "restricted", allowedOriginCount: -1, deniedOriginCount: 0, ipLiteralsBlocked: false },
      { kind: "restricted", allowedOriginCount: 1.5, deniedOriginCount: 0, ipLiteralsBlocked: false },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: "2", ipLiteralsBlocked: false },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 0, ipLiteralsBlocked: "yes" },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 0 },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 1, ipLiteralsBlocked: false, origins: ["https://ads.example.test"] },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 1, ipLiteralsBlocked: false, note: "x" },
      { kind: "restricted", allowedOriginCount: Number.NaN, deniedOriginCount: 0, ipLiteralsBlocked: false },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: Number.POSITIVE_INFINITY, ipLiteralsBlocked: false },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 2 ** 53, ipLiteralsBlocked: false },
      { kind: "restricted", allowedOriginCount: null, deniedOriginCount: null, ipLiteralsBlocked: false },
      // A field supplied only by the prototype does not count: the validator reads own properties.
      Object.assign(Object.create({ deniedOriginCount: 1, ipLiteralsBlocked: true }), { kind: "restricted", allowedOriginCount: null })
    ]) {
      expect(() =>
        attestOmegaSurface({
          declaration: { ...declaration(), browserOriginPolicy: knownSurfaceFact(bad as never) },
          composition: composition(controller())
        })
      ).toThrow(/browserOriginPolicy/);
    }
  });

  it("carries declared divergences through without letting them change a fact", () => {
    const rationale =
      "this surface runs on a non-ephemeral operator machine, which is a product decision.";
    const result = attestOmegaSurface({
      declaration: {
        ...declaration(),
        declaredDivergences: [{ axis: "sandboxRestrictions", rationale }]
      },
      composition: composition(controller())
    });
    expect(result.attestation.declaredDivergences).toEqual([
      { axis: "sandboxRestrictions", rationale }
    ]);
    expect(result.attestation.facts.sandboxRestrictions.known).toBe(true);
  });
});

function declaration(): OmegaSurfaceDeclaration {
  return {
    surfaceId: "fixture-surface",
    browserOriginPolicy: knownSurfaceFact({ kind: "no-browser" }),
    sandboxRestrictions: knownSurfaceFact({
      commandDenylist: [],
      forbiddenPaths: [],
      inheritEnv: false,
      confineShell: "off"
    }),
    organPosture: knownSurfaceFact("flagship"),
    verifier: knownSurfaceFact({
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: "not-applicable"
    }),
    maxTurns: knownSurfaceFact(6),
    societyMode: knownSurfaceFact("off")
  };
}

function composition(
  live: CanonicalAgentController,
  overrides: { readonly mountedToolNames?: readonly string[] } = {}
) {
  const mountedToolNames = overrides.mountedToolNames ?? ["fixture_read"];
  return {
    controller: live,
    agent: {
      id: "fixture-agent",
      name: "Fixture Agent",
      instructions: "Use the fixture and report the result.",
      model: "fixture-model",
      tools: [...mountedToolNames]
    },
    mountedToolNames,
    executionId: "fixture-execution",
    surface: SURFACE,
    modelRoute: { providerId: "fixture-model" },
    memoryContext: { mode: "fixture" },
    societyDeclaration: { mode: "single-agent" },
    sandboxIdentity: { kind: "local" },
    rsi: { enabled: false, state: { mode: "disabled" } }
  };
}

function provider(): ModelProvider {
  return {
    id: "fixture-model",
    supports: ["text"],
    async generate() {
      return { content: "fixture" };
    }
  };
}

function controller(): CanonicalAgentController {
  return createCanonicalAgentController({
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider()),
      tools: new ToolRegistry().register(fixtureTool("fixture_read")),
      maxTurns: 6,
      sandboxFactory: () => fixtureSandbox()
    },
    organProfileId: "omega-organ-profile/surface-declaration-test-v1",
    budgetMode: "unbounded"
  });
}

function controllerWithDelegateTool(): CanonicalAgentController {
  return createCanonicalAgentController({
    runtimeOptions: {
      providers: new ProviderRegistry().register(provider()),
      tools: new ToolRegistry()
        .register(fixtureTool("fixture_read"))
        .register(fixtureTool("delegate_to_society")),
      maxTurns: 6,
      sandboxFactory: () => fixtureSandbox()
    },
    organProfileId: "omega-organ-profile/surface-declaration-test-v1",
    budgetMode: "unbounded"
  });
}

function fixtureTool(name: string) {
  return {
    name,
    description: "A hermetic fixture tool.",
    inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: { mode: "never" as const, reason: "Hermetic fixture." } },
    execute: () => ({ ok: true })
  };
}

function fixtureSandbox() {
  return {
    mode: "local" as const,
    run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
    readFile: async () => "",
    writeFile: async () => {},
    listFiles: async () => [],
    deleteFile: async () => {}
  };
}
