// EXPRESSIBILITY PROOFS for `OmegaSurfaceBinding` — can one type carry what the TUI, the managed
// authored agent, the web chat and the benchmark harness ACTUALLY do, without flattening any of it?
//
// Each proof does the same three things:
//   1. Builds a binding from that surface's real current values (every one cited to a call site).
//   2. Builds the controller THE SURFACE'S OWN WAY and asserts the binding-assembled controller has
//      a byte-equal receipt fingerprint. Without this the attestation comparison would be circular.
//   3. Builds the attestation THE SURFACE EMITS TODAY from that controller and the surface's exact
//      `createCanonicalOmegaExecutionCompositionAttestation` arguments, and asserts the binding's
//      attestation is byte-equal to it.
//
// HONESTY BOUND, stated once and repeated in the report: for the TUI, managed and chat the reference
// side is RECONSTRUCTED from the cited call sites, not captured from a live surface run. Nothing was
// executed on any surface. `@omega/agent-harness` cannot import `@omega/cli` (the dependency runs the
// other way, cli/package.json), and the managed executor is not on `@omega/core`'s exports map, so
// those surfaces' constants and prompt/tool inventories are transcribed with file:line rather than
// imported. The bench proof is the one non-transcribed case: its reference is the real
// `observeBenchSurfaceComposition` from `bench-surface-attestation.ts`, and its controller reference
// is a real `createOmega` app, the same constructor `create-harness-agent.ts:328` uses.

import { describe, expect, it } from "vitest";

import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
  ProviderRegistry,
  ToolRegistry,
  agent,
  createCanonicalAgentController,
  createCanonicalOmegaExecutionCompositionAttestation,
  createOmega,
  type AdversarialVerifyRuntimeOptions,
  type CanonicalAgentController,
  type CanonicalResolvedRuntimeManifest,
  type JsonValue,
  type MemoryStore,
  type ModelProvider,
  type Sandbox,
  type SandboxFactory,
  type ToolDefinition
} from "@omega/core";

import { alphaParityProfile, fullProfile, type HarnessProfile } from "./profiles.js";
import {
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  createAlphaParityRuntimeComposition,
  createHarnessRuntimeComposition
} from "./runtime-composition.js";
import {
  knownSurfaceFact,
  surfaceParityAttestationFromExecutionComposition,
  type SurfaceParityAttestation,
  type SurfaceVerifierIdentity
} from "./surface-parity-attestation.js";
import { compareSurfaceParityAttestations } from "./surface-parity-gate.js";
import {
  OMEGA_SURFACE_BINDING_PROTOCOL,
  type OmegaSurfaceBinding,
  type SurfaceBudgetBinding,
  type SurfaceSandboxBinding
} from "./surface-binding.js";
import { assertOmegaSurfaceBinding } from "./surface-binding-validation.js";
import { assembleSurface } from "./assemble-surface.js";
import { surfaceOrganPostureFromWiring } from "./surface-organ-posture.js";
import { BENCH_SANDBOX_RESTRICTIONS } from "./bench-surface-binding.js";
import {
  BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE,
  benchBrowserOriginPolicy,
  observeBenchSurfaceComposition
} from "./bench-surface-attestation.js";

/* ------------------------------------------------------------------ shared hermetic fixtures --- */

const PROVIDER: ModelProvider = {
  id: "fixture-model",
  supports: ["text"],
  async generate() {
    return { content: "fixture" };
  }
};

/** One shared factory object, so `sandbox.factoryImplementationRevision` is trivially comparable. */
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

/** A memory store that is NOT `InMemoryMemoryStore`, so core's default manifest reports `custom`. */
class FixtureDurableMemoryStore {
  async append(): Promise<void> {}
  async recall(): Promise<[]> {
    return [];
  }
}
const DURABLE_MEMORY = new FixtureDurableMemoryStore() as unknown as MemoryStore;

function fixtureTool(name: string, approvalMode: "always" | "never"): ToolDefinition {
  return {
    name,
    description: `Fixture tool ${name}.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { approval: { mode: approvalMode, reason: "Transcribed surface posture." } },
    execute: () => ({ ok: true })
  };
}

/** A stand-in for the substituted chat skeptic (`omega-runtime.ts:262-311`). */
const CHAT_MODEL_SKEPTIC: AdversarialVerifyRuntimeOptions = {
  verifier: {
    async verify() {
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: true };
    }
  },
  maxRetries: 3
} as unknown as AdversarialVerifyRuntimeOptions;

function registryOf(tools: readonly ToolDefinition[]): ToolRegistry {
  let registry = new ToolRegistry();
  for (const tool of tools) registry = registry.register(tool);
  return registry;
}

function providerRegistry(): ProviderRegistry {
  return new ProviderRegistry().register(PROVIDER);
}

/** The hosted product's managed profile: alpha's organs, re-idded, with `abstain` stated not inherited. */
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

/** Assert the binding's attestation is byte-equal to the one the surface emits today. */
function expectMatchesTodayAttestation(
  assembled: ReturnType<typeof assembleSurface>,
  today: ReturnType<typeof createCanonicalOmegaExecutionCompositionAttestation>,
  verifier: SurfaceVerifierIdentity,
  societyMode: "off" | "delegate-tool" | "orchestrated"
): SurfaceParityAttestation {
  expect(assembled.executionComposition).toBeDefined();
  expect(assembled.executionComposition?.attestationFingerprint).toBe(today.attestationFingerprint);
  const projected = surfaceParityAttestationFromExecutionComposition({
    attestation: today,
    surfaceId: assembled.surface.id,
    browserOriginPolicy: assembled.binding.browser.originPolicy,
    sandboxRestrictions: knownSurfaceFact(assembled.binding.sandbox.restrictions),
    organPosture: knownSurfaceFact(assembled.binding.composition.organPosture.posture),
    verifier: knownSurfaceFact(verifier),
    maxTurns: knownSurfaceFact(assembled.binding.budget.maxTurns),
    societyMode: knownSurfaceFact(societyMode)
  });
  expect(assembled.attestation).toEqual(projected);
  return projected;
}

/* --------------------------------------------------------------------------- PROOF 1 — TUI ----- */

// live-controller.ts:816-820.
const TUI_SURFACE = {
  id: "local-tui",
  presentationMode: "ink-tui/v1",
  transportMode: "local-controller/v1",
  agentId: "omega-chat",
  agentName: "Omega Chat"
} as const;

// agent-runtime.ts:83-91 — {mode:"always"} on terminal/fileWrite/fileDelete/shell/edit. A five-tool
// stand-in for an inventory the audit itself refused to count (§E) and this package cannot import.
const TUI_TOOLS: readonly ToolDefinition[] = [
  fixtureTool("terminal_exec", "always"),
  fixtureTool("file_write", "always"),
  fixtureTool("file_delete", "always"),
  fixtureTool("shell", "always"),
  fixtureTool("edit_file", "always")
];

const TUI_ORGANS = { adversarialVerify: CHAT_MODEL_SKEPTIC };

/** omega-runtime.ts:326-360 — the model-skeptic manifest, including its organ-config rewrite. */
function tuiResolvedRuntime(): CanonicalResolvedRuntimeManifest {
  const alpha = createAlphaParityRuntimeComposition();
  const manifest = alpha.createResolvedRuntimeManifest({
    runtimeOrgans: TUI_ORGANS,
    approvalMode: "require-approval",
    riskThreshold: "high",
    memoryMode: "custom",
    durability: "none",
    sandboxKind: "runtime-sandbox-factory",
    policyMode: "none",
    budgetMode: "unbounded"
  });
  return {
    ...manifest,
    organs: manifest.organs.map((organ) =>
      organ.id === "adversarialVerify"
        ? { id: organ.id, config: TUI_SKEPTIC_ORGAN_CONFIG }
        : organ
    )
  };
}

// omega-runtime.ts:346-356 verbatim for the no-forge case.
const TUI_SKEPTIC_ORGAN_CONFIG = { mode: "model_skeptic", maxRetries: 3, onError: "block" } as const;

const TUI_MODEL_ROUTE: JsonValue = {
  backend: "vertex",
  provider: "fixture-model",
  providerId: "fixture-model",
  model: "fixture-model",
  providerSource: "flag",
  authMode: "service-account",
  reasoningEffort: "medium",
  retryPolicy: { protocol: "omega-model-transport-retry/v1", maxRetries: 2, baseDelayMs: 250, maxDelayMs: 4000 }
};
const TUI_MEMORY_CONTEXT: JsonValue = {
  mode: "FixtureDurableMemoryStore",
  durability: "FixtureSessionStore",
  workspaceId: "workspace-1",
  sessionId: "session-1"
};
const TUI_SOCIETY: JsonValue = {
  routeMode: "single",
  societyModeOn: false,
  societyAutoMode: false,
  societyElasticMode: false,
  depth: null,
  maxAgents: null
};
const TUI_SANDBOX_IDENTITY: JsonValue = {
  containment: "process-local",
  hardIsolationProven: false,
  workspaceId: "workspace-1"
};
const TUI_RSI = { enabled: false, state: { mode: "disabled" } } as const;

function tuiBinding(): OmegaSurfaceBinding {
  const alpha = createAlphaParityRuntimeComposition();
  const instructions = "Omega interactive chat capability prompt.".padEnd(9_901, " ").trim();
  return {
    protocol: OMEGA_SURFACE_BINDING_PROTOCOL,
    executionId: "session-1:owner-1:1",
    surface: TUI_SURFACE,
    composition: {
      runtime: alpha,
      // omega-runtime.ts:85,231-235 — flagship organs, no executed verifier sandbox, no forge.
      organProfileId: "omega-chat-model_skeptic/v1",
      organPosture: surfaceOrganPostureFromWiring({
        organs: TUI_ORGANS,
        decidedBy: "createChatOmegaRuntime (cli/src/chat/omega-runtime.ts)"
      }),
      organs: TUI_ORGANS,
      resolvedRuntimeSource: "composition",
      resolvedRuntimeOrganConfigs: { adversarialVerify: TUI_SKEPTIC_ORGAN_CONFIG },
      rsi: TUI_RSI,
      verifierSubstitution: {
        mode: "model-skeptic",
        implementationId: "chat-model-skeptic-verifier",
        reason:
          "omega-runtime.ts:389-401 substitutes createChatModelSkepticVerifier whenever no " +
          "executedVerifierSandboxFactory is present, which is everything except Docker isolation."
      }
    },
    prompt: {
      instructions,
      segments: [
        { id: "tui-capability-prompt", chars: instructions.length, dispatchVarying: false },
        { id: "cross-session-memory-prefix", chars: 0, dispatchVarying: true }
      ],
      // The TUI composes its own instructions (omega-runtime.ts:504-506) before dispatch.
      completionInstructionsApplied: true
    },
    tools: {
      inventory: TUI_TOOLS,
      reproducibility: "host-state-dependent",
      hostStateSources: [
        "persisted forged tools under <workspace>/.omega (live-controller.ts:2051,2666)",
        "user-configured MCP servers (tool-runtime.ts:1246)",
        "TUI sim fixture tools (live-controller.ts:2634)"
      ]
    },
    browser: {
      // browser-tools-provider/src/index.ts:746-748 — allowedOrigins undefined builds no policy.
      originPolicy: knownSurfaceFact({ kind: "unrestricted" }),
      session: "operator-machine",
      egressEnforcement: "none",
      // approval-gate.ts:124-125 auto-approves before the annotation is read.
      approvalShortCircuit: true
    },
    sandbox: tuiSandbox(),
    approval: {
      mode: "require-approval",
      riskThreshold: "high",
      posture: "default",
      transport: "interactive-terminal",
      approveTool: APPROVE_TOOL,
      toolApprovalModes: {
        terminal_exec: "always",
        file_write: "always",
        file_delete: "always",
        shell: "always",
        edit_file: "always"
      },
      policyMode: "none"
    },
    model: {
      providers: [PROVIDER],
      agentModel: PROVIDER.id,
      route: TUI_MODEL_ROUTE,
      // live-controller.ts:4354-4375 — the TUI can switch vendor mid-turn.
      midTurnFailover: true
    },
    budget: {
      maxTurns: Number.MAX_SAFE_INTEGER,
      toolConcurrency: alphaParityProfile().toolConcurrency,
      budgetMode: "unbounded",
      providerDeadlineMs: 300_000
    },
    memory: {
      store: DURABLE_MEMORY,
      mode: "custom",
      durability: "none",
      promptInjection: "runtime-policy",
      toolLevelRecall: true,
      contextFacts: TUI_MEMORY_CONTEXT
    },
    society: { mode: "off", executesInsideController: false, declaration: TUI_SOCIETY },
    lifecycle: {}
  };
}

/** cli/src/chat/sandbox-policy.ts:11-12,36-49 — the denylist managed has no equivalent of. */
function tuiSandbox(): SurfaceSandboxBinding {
  return {
    factory: SANDBOX_FACTORY,
    kind: "runtime-sandbox-factory",
    identityFacts: TUI_SANDBOX_IDENTITY,
    restrictions: {
      commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"],
      forbiddenPaths: [".git", ".env", ".ssh", "secrets", ".omega"],
      inheritEnv: false,
      confineShell: "auto"
    },
    isolatedVerifierAttemptSupported: false,
    ephemerality: "persistent",
    disposeAfterRun: false
  };
}

/** omega-runtime.ts:459-483 — the controller the TUI actually builds. */
function tuiSurfaceWayController(): CanonicalAgentController {
  return createCanonicalAgentController({
    runtimeOptions: {
      providers: providerRegistry(),
      tools: registryOf(TUI_TOOLS),
      sandboxFactory: SANDBOX_FACTORY,
      disposeSandboxAfterRun: false,
      memory: DURABLE_MEMORY,
      approveTool: APPROVE_TOOL,
      maxTurns: Number.MAX_SAFE_INTEGER,
      toolConcurrency: alphaParityProfile().toolConcurrency,
      approvalRiskThreshold: "high",
      ...TUI_ORGANS
    },
    organProfileId: "omega-chat-model_skeptic/v1",
    budgetMode: "unbounded",
    approvalMode: "require-approval",
    resolvedRuntime: tuiResolvedRuntime()
  });
}

/* ----------------------------------------------------------------------- PROOF 2/3 — managed --- */

// core/src/harness-os/managed/agent-loop/executor.ts:133-137.
const MANAGED_SURFACE = {
  id: "managed-agent-goal",
  presentationMode: "managed-agent-events/v1",
  transportMode: "managed-task-driver/v1",
  agentId: "managed-agent",
  agentName: "Managed Agent"
} as const;

const MANAGED_MODEL_ROUTE: JsonValue = {
  providerId: "fixture-model",
  configuredProviderIds: ["fixture-model"],
  authoredModel: null,
  routing: null,
  routingReceipt: null
};
const MANAGED_MEMORY_CONTEXT: JsonValue = {
  mode: "managed-scoped-memory",
  durability: "managed-memory-and-task-journal",
  recalledLessonsApplied: false,
  workspaceId: "workspace-1"
};
const MANAGED_SOCIETY: JsonValue = {
  mechanism: "bounded-managed-nested-runtime/v1",
  maxConcurrentRuns: 1,
  delegateToolMounted: false,
  nestedApprovalPolicy: "approval-free-tools-only"
};
const MANAGED_SANDBOX_IDENTITY: JsonValue = {
  kind: "local",
  workspaceId: "workspace-1",
  providerId: "local"
};
const MANAGED_RSI = {
  enabled: false,
  state: { mode: "not-mounted-in-managed-agent-goal-hot-path" }
} as const;

/** executor.ts:1386-1395 — spec.purpose, then alpha's completion instructions, then recall. */
const MANAGED_INSTRUCTIONS = "Keep the workspace's release notes current.";

function managedSandbox(): SurfaceSandboxBinding {
  return {
    factory: SANDBOX_FACTORY,
    // workspace/index.ts:340 — sandboxPolicy {kind:"local", …}.
    kind: "local",
    identityFacts: MANAGED_SANDBOX_IDENTITY,
    // grep commandDenylist|antiLeak over the hosted product's packages/managed-runtime/src and
    // packages/server/src/workspace returns ZERO hits (audit §B1). Denying nothing is a
    // fact this binding states, not a field it omits.
    restrictions: {
      commandDenylist: [],
      forbiddenPaths: [],
      inheritEnv: true,
      confineShell: "off"
    },
    // sandbox-adapter.ts:128-131 leaves beginExecutedVerificationAttempt undefined unless the
    // sandbox kind is "container"; the spec is "local", so core installs the accepting stub.
    isolatedVerifierAttemptSupported: false,
    ephemerality: "unverified",
    disposeAfterRun: false
  };
}

function managedBudget(): SurfaceBudgetBinding {
  return {
    maxTurns: Number.MAX_SAFE_INTEGER,
    toolConcurrency: alphaParityProfile().toolConcurrency,
    budgetMode: "unbounded"
  };
}

/**
 * `autonomy` is the ONLY axis that forks managed from chat at the daemon
 * (the hosted `daemon.ts:4406-4422`): authored ⇒ `review` ⇒ `{mode:"always"}` and frozen-empty browser
 * origins; the default workspace agent ⇒ `auto` ⇒ `{mode:"never"}` and `undefined` origins.
 */
function managedFamilyBinding(autonomy: "review" | "auto"): OmegaSurfaceBinding {
  const composition = createHarnessRuntimeComposition({ profile: managedProfile() });
  const approvalMode = autonomy === "review" ? "always" : "never";
  const tools = [
    fixtureTool("terminal_exec", approvalMode),
    fixtureTool("file_write", approvalMode),
    fixtureTool("web_search", approvalMode),
    fixtureTool("browser_navigate", approvalMode)
  ];
  return {
    protocol: OMEGA_SURFACE_BINDING_PROTOCOL,
    executionId: "managed-task-1",
    surface: autonomy === "review"
      ? MANAGED_SURFACE
      : { ...MANAGED_SURFACE, id: "managed-agent-goal", agentId: "workspace-default-agent" },
    composition: {
      runtime: composition,
      organProfileId: "managed-v1",
      // This fixture wires no organs, so the observed posture is lean. The real managed daemon
      // builds them unconditionally and would observe flagship — that difference is the point of
      // making the posture a compared fact instead of an assumption.
      organPosture: surfaceOrganPostureFromWiring({
        organs: undefined,
        decidedBy: "the managed agent-loop executor (core harness-os/managed/agent-loop/executor.ts)"
      }),
      resolvedRuntimeSource: "composition",
      rsi: MANAGED_RSI
    },
    prompt: {
      instructions: composition.composeInstructions(MANAGED_INSTRUCTIONS),
      segments: [
        { id: "spec.purpose", chars: MANAGED_INSTRUCTIONS.length, dispatchVarying: false },
        {
          id: "completion-instructions",
          chars: composition.completionInstructions?.length ?? 0,
          dispatchVarying: false
        },
        { id: "recalled-lessons", chars: 0, dispatchVarying: true }
      ],
      completionInstructionsApplied: true
    },
    tools: { inventory: tools, reproducibility: "deterministic", hostStateSources: [] },
    browser: autonomy === "review"
      ? {
          // the hosted daemon.ts:477 — EMPTY_MANAGED_BROWSER_ALLOWED_ORIGINS = Object.freeze([]).
          originPolicy: knownSurfaceFact({ kind: "allowlist", origins: [] }),
          session: "daemon-owned",
          egressEnforcement: "pre-egress-wrapper",
          approvalShortCircuit: false
        }
      : {
          // daemon.ts:4408-4411 — the default workspace agent gets `undefined` ⇒ the open web.
          originPolicy: knownSurfaceFact({ kind: "unrestricted" }),
          session: "daemon-owned",
          egressEnforcement: "pre-egress-wrapper",
          approvalShortCircuit: false
        },
    sandbox: managedSandbox(),
    approval: {
      // executor.ts:1432 — riskyActions "deny" ⇒ deny, otherwise require-approval.
      mode: "require-approval",
      riskThreshold: "high",
      posture: autonomy,
      transport: "durable-task-suspend",
      approveTool: APPROVE_TOOL,
      toolApprovalModes: Object.fromEntries(tools.map((tool) => [tool.name, approvalMode])),
      policyMode: "none"
    },
    model: {
      providers: [PROVIDER],
      agentModel: PROVIDER.id,
      route: MANAGED_MODEL_ROUTE,
      midTurnFailover: false
    },
    budget: managedBudget(),
    memory: {
      // executor.ts:1405-1445 passes NO runtime memory. "managed-scoped-memory" is a manifest label.
      mode: "managed-scoped-memory",
      durability: "managed-memory-and-task-journal",
      promptInjection: "host-prompt-append",
      toolLevelRecall: true,
      contextFacts: MANAGED_MEMORY_CONTEXT
    },
    society: {
      mode: "off",
      executesInsideController: true,
      declaration: MANAGED_SOCIETY
    },
    lifecycle: {}
  };
}

/** executor.ts:1405-1447 — the controller the managed executor actually builds. */
function managedSurfaceWayController(tools: readonly ToolDefinition[]): CanonicalAgentController {
  const composition = createHarnessRuntimeComposition({ profile: managedProfile() });
  return createCanonicalAgentController({
    runtimeOptions: {
      providers: providerRegistry(),
      tools: registryOf(tools),
      sandboxFactory: SANDBOX_FACTORY,
      disposeSandboxAfterRun: false,
      executedVerifierSandboxFactory: undefined,
      approveTool: APPROVE_TOOL,
      maxTurns: Number.MAX_SAFE_INTEGER,
      toolConcurrency: alphaParityProfile().toolConcurrency,
      approvalRiskThreshold: "high"
    },
    organProfileId: "managed-v1",
    budgetMode: "unbounded",
    approvalMode: "require-approval",
    resolvedRuntime: composition.createResolvedRuntimeManifest({
      runtimeOrgans: {},
      approvalMode: "require-approval",
      riskThreshold: "high",
      memoryMode: "managed-scoped-memory",
      durability: "managed-memory-and-task-journal",
      sandboxKind: "local",
      policyMode: "none",
      budgetMode: "unbounded"
    })
  });
}

/* ------------------------------------------------------------------------- PROOF 4 — bench ----- */

const BENCH_TOOLS: readonly ToolDefinition[] = [
  fixtureTool("file_read", "never"),
  fixtureTool("file_write", "never")
];

function benchBinding(): OmegaSurfaceBinding {
  const profile = fullProfile();
  const composition = createHarnessRuntimeComposition({ profile });
  const instructions = composition.composeInstructions("You are Omega, a rigorous autonomous agent.");
  return {
    protocol: OMEGA_SURFACE_BINDING_PROTOCOL,
    executionId: "bench-task-1",
    surface: {
      id: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.surfaceName,
      presentationMode: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.presentationMode,
      transportMode: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.transportMode,
      agentId: `harness-${profile.id}`,
      agentName: "Omega Harness Agent"
    },
    composition: {
      runtime: composition,
      // create-harness-agent.ts:328-349 passes no `controller` block, so core's defaults apply.
      organProfileId: OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
      organPosture: surfaceOrganPostureFromWiring({
        organs: undefined,
        decidedBy: "the benchmark harness profile (create-harness-agent.ts)"
      }),
      resolvedRuntimeSource: "runtime-default",
      rsi: { enabled: false, state: { mode: "not-mounted-in-agent-harness-composition" } }
    },
    prompt: {
      instructions,
      segments: [
        { id: "bench-default-instructions", chars: instructions.length, dispatchVarying: false }
      ],
      completionInstructionsApplied: true
    },
    tools: { inventory: BENCH_TOOLS, reproducibility: "deterministic", hostStateSources: [] },
    browser: {
      // buildHarnessToolkit mounts no browser at all; with no host-injected tools that is a fact.
      originPolicy: benchBrowserOriginPolicy([]),
      session: "none",
      egressEnforcement: "none",
      approvalShortCircuit: false
    },
    sandbox: {
      factory: SANDBOX_FACTORY,
      kind: "runtime-sandbox-factory",
      identityFacts: {
        mode: "local",
        hostSuppliedSandboxFactory: false,
        isolatedVerifierAttemptAvailable: false
      },
      restrictions: {
        commandDenylist: [],
        forbiddenPaths: [],
        inheritEnv: true,
        confineShell: "off"
      },
      isolatedVerifierAttemptSupported: false,
      ephemerality: "ephemeral",
      disposeAfterRun: true
    },
    approval: {
      // fullProfile governance is `auto-approve`, which strips the gates: no handler ⇒ deny posture.
      mode: "deny",
      riskThreshold: "high",
      posture: "auto-approve",
      transport: "none",
      toolApprovalModes: Object.fromEntries(BENCH_TOOLS.map((tool) => [tool.name, "never"])),
      policyMode: "none"
    },
    model: {
      providers: [PROVIDER],
      agentModel: PROVIDER.id,
      route: {
        providerId: PROVIDER.id,
        agentModel: PROVIDER.id,
        injectedProvider: true,
        requestedModelSpec: null,
        spendBudgeted: false
      },
      midTurnFailover: false
    },
    budget: { maxTurns: profile.maxTurns, toolConcurrency: profile.toolConcurrency, budgetMode: "unbounded" },
    memory: {
      mode: "in-memory",
      durability: "none",
      promptInjection: "none",
      toolLevelRecall: false,
      contextFacts: { mode: "fresh-per-task", durableMindMounted: false }
    },
    society: {
      mode: "off",
      executesInsideController: false,
      declaration: {
        mechanism: "harness-orchestrated/v1",
        mode: "off",
        maxPeerRounds: null
      }
    },
    lifecycle: {}
  };
}

/* ------------------------------------------------------------------------------------ proofs --- */

describe("OmegaSurfaceBinding expresses each surface's real composition", () => {
  it("PROOF 1 — TUI: substituted verifier, unrestricted operator browser, rm denylist, unbounded turns", () => {
    const binding = tuiBinding();
    const assembled = assembleSurface(binding);

    // (2) The binding determines the controller the TUI builds by hand, INCLUDING the organ-config
    // rewrite the model-skeptic substitution performs on the resolved-runtime manifest.
    expect(assembled.controller.receipt.fingerprint).toBe(
      tuiSurfaceWayController().receipt.fingerprint
    );
    expect(
      assembled.controller.receipt.identity.resolvedRuntime.organs.find(
        (organ) => organ.id === "adversarialVerify"
      )?.config
    ).toEqual(TUI_SKEPTIC_ORGAN_CONFIG);

    // (3) The attestation the TUI emits today, from the same controller and the same arguments.
    const today = createCanonicalOmegaExecutionCompositionAttestation({
      controller: assembled.controller,
      agent: assembled.agentSpec,
      mountedToolNames: assembled.agentSpec.tools ?? [],
      executionId: binding.executionId,
      surface: {
        surfaceName: TUI_SURFACE.id,
        presentationMode: TUI_SURFACE.presentationMode,
        transportMode: TUI_SURFACE.transportMode
      },
      modelRoute: TUI_MODEL_ROUTE,
      memoryContext: TUI_MEMORY_CONTEXT,
      societyDeclaration: TUI_SOCIETY,
      sandboxIdentity: TUI_SANDBOX_IDENTITY,
      rsi: TUI_RSI
    });
    expectMatchesTodayAttestation(
      assembled,
      today,
      // The profile declares executed-spec and fail-CLOSED; the surface substitutes a model skeptic.
      // The substitution weakens the mode and may not touch the posture.
      {
        mode: "model-skeptic",
        isolationUnavailable: "block",
        implementationId: "chat-model-skeptic-verifier"
      },
      "off"
    );

    expect(assembled.attestation.facts.browserOriginPolicy).toEqual(
      knownSurfaceFact({ kind: "unrestricted" })
    );
    expect(assembled.attestation.facts.maxTurns).toEqual(knownSurfaceFact(Number.MAX_SAFE_INTEGER));
    expect(assembled.binding.sandbox.restrictions.commandDenylist).toContain("rm");
    expect(assembled.binding.tools.reproducibility).toBe("host-state-dependent");
  });

  it("PROOF 2 — managed authored agent: deny-all browser origins, no runtime memory, abstaining verifier", () => {
    const binding = managedFamilyBinding("review");
    const assembled = assembleSurface(binding);

    expect(assembled.controller.receipt.fingerprint).toBe(
      managedSurfaceWayController(binding.tools.inventory).receipt.fingerprint
    );

    const today = createCanonicalOmegaExecutionCompositionAttestation({
      controller: assembled.controller,
      agent: assembled.agentSpec,
      mountedToolNames: assembled.agentSpec.tools ?? [],
      executionId: binding.executionId,
      surface: {
        surfaceName: MANAGED_SURFACE.id,
        presentationMode: MANAGED_SURFACE.presentationMode,
        transportMode: MANAGED_SURFACE.transportMode
      },
      modelRoute: MANAGED_MODEL_ROUTE,
      memoryContext: MANAGED_MEMORY_CONTEXT,
      societyDeclaration: MANAGED_SOCIETY,
      sandboxIdentity: MANAGED_SANDBOX_IDENTITY,
      rsi: MANAGED_RSI
    });
    expectMatchesTodayAttestation(
      assembled,
      today,
      // Declared executed-spec, no isolated attempt available, fail-OPEN: the always-accepting stub.
      {
        mode: "executed-spec",
        isolationUnavailable: "abstain",
        implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
      },
      "off"
    );

    // Every navigation denied, and the difference from `unrestricted` survives the round trip.
    expect(assembled.attestation.facts.browserOriginPolicy).toEqual(
      knownSurfaceFact({ kind: "allowlist", origins: [] })
    );
    // A surface with no runtime memory at all is expressible: the store is absent, not defaulted.
    expect(binding.memory.store).toBeUndefined();
    expect(assembled.controller.runtime.memory.constructor.name).toBe("InMemoryMemoryStore");
    expect(assembled.attestation.facts.memoryMode).toEqual(knownSurfaceFact("managed-scoped-memory"));
    // Nothing is denied, and that is stated rather than omitted.
    expect(binding.sandbox.restrictions.commandDenylist).toEqual([]);
  });

  it("PROOF 3 — web chat: the same executor with the open web and no approval gate", () => {
    const binding = managedFamilyBinding("auto");
    const assembled = assembleSurface(binding);

    const today = createCanonicalOmegaExecutionCompositionAttestation({
      controller: assembled.controller,
      agent: assembled.agentSpec,
      mountedToolNames: assembled.agentSpec.tools ?? [],
      executionId: binding.executionId,
      surface: {
        surfaceName: MANAGED_SURFACE.id,
        presentationMode: MANAGED_SURFACE.presentationMode,
        transportMode: MANAGED_SURFACE.transportMode
      },
      modelRoute: MANAGED_MODEL_ROUTE,
      memoryContext: MANAGED_MEMORY_CONTEXT,
      societyDeclaration: MANAGED_SOCIETY,
      sandboxIdentity: MANAGED_SANDBOX_IDENTITY,
      rsi: MANAGED_RSI
    });
    expectMatchesTodayAttestation(
      assembled,
      today,
      {
        mode: "executed-spec",
        isolationUnavailable: "abstain",
        implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
      },
      "off"
    );
    expect(assembled.attestation.facts.browserOriginPolicy).toEqual(
      knownSurfaceFact({ kind: "unrestricted" })
    );
    expect(binding.approval.toolApprovalModes["terminal_exec"]).toBe("never");
  });

  it("PROOF 4 — bench harness: reproduces observeBenchSurfaceComposition exactly", () => {
    const binding = benchBinding();
    const assembled = assembleSurface(binding);
    const profile = fullProfile();

    // (2) The binding reproduces `createOmega`'s controller, including core's DERIVED manifest —
    // the bench path declares none, and forcing a composition-built one would change its identity.
    const benchAgent = agent({
      id: binding.surface.agentId,
      name: binding.surface.agentName,
      instructions: binding.prompt.instructions,
      model: PROVIDER.id,
      tools: [...BENCH_TOOLS]
    });
    const app = createOmega({
      providers: [PROVIDER],
      sandboxFactory: SANDBOX_FACTORY,
      disposeSandboxAfterRun: true,
      maxTurns: profile.maxTurns,
      toolConcurrency: profile.toolConcurrency,
      approvalRiskThreshold: "high",
      agents: [benchAgent],
      defaultAgent: benchAgent.spec.id
    });
    expect(assembled.controller.receipt.fingerprint).toBe(app.controller.receipt.fingerprint);
    for (const organ of assembled.controller.receipt.identity.resolvedRuntime.organs) {
      expect(organ.config).toEqual({ enabled: true });
    }

    // (3) The reference here is the REAL bench observer, not a transcription.
    const today = observeBenchSurfaceComposition({
      controller: assembled.controller,
      agentSpec: assembled.agentSpec,
      mountedToolNames: assembled.agentSpec.tools ?? [],
      executionId: binding.executionId,
      profile,
      executedVerification: composedExecutedVerification(),
      effectiveMaxTurns: profile.maxTurns,
      modelRoute: binding.model.route,
      memoryContext: binding.memory.contextFacts,
      societyDeclaration: binding.society.declaration,
      sandboxIdentity: binding.sandbox.identityFacts,
      browserOriginPolicy: binding.browser.originPolicy,
      // Read off the same binding, so this stays a cross-check between two code paths rather than
      // two transcriptions of one literal.
      sandboxRestrictions: knownSurfaceFact(binding.sandbox.restrictions),
      organPosture: knownSurfaceFact(binding.composition.organPosture.posture)
    });
    expect(assembled.attestation).toEqual(today.surfaceParity);
    expect(assembled.executionComposition?.attestationFingerprint).toBe(
      today.executionComposition?.attestationFingerprint
    );
    expect(assembled.attestation.facts.maxTurns).toEqual(knownSurfaceFact(10_000));
    expect(assembled.attestation.facts.verifier).toEqual(
      knownSurfaceFact({
        mode: "model-skeptic",
        isolationUnavailable: "not-applicable",
        implementationId: "not-applicable"
      })
    );
  });

  it("catches the managed/chat capability fork in exactly the two fields the audit names", () => {
    const managed = assembleSurface(managedFamilyBinding("review")).attestation;
    const chat = assembleSurface(managedFamilyBinding("auto")).attestation;
    const comparison = compareSurfaceParityAttestations(managed, chat);
    expect(comparison.parity).toBe(false);
    expect(comparison.divergences.map((divergence) => divergence.fact).sort()).toEqual([
      "browserOriginPolicy",
      "toolInventoryHash"
    ]);
  });
});

function composedExecutedVerification(): {
  readonly isolationUnavailable: "not-applicable";
  readonly verifierImplementationId: string;
} {
  return createHarnessRuntimeComposition({ profile: fullProfile() }).provenance
    .executedVerification as {
    readonly isolationUnavailable: "not-applicable";
    readonly verifierImplementationId: string;
  };
}

/* -------------------------------------------------------------------- assembleSurface rules ---- */

describe("assembleSurface enforces the audit's invariant 1", () => {
  it("emits the attestation as a byproduct — there is no assembly that skips it", () => {
    const emitted: SurfaceParityAttestation[] = [];
    const binding: OmegaSurfaceBinding = {
      ...benchBinding(),
      lifecycle: { onSurfaceAttestation: (attestation) => emitted.push(attestation) }
    };
    const assembled = assembleSurface(binding);
    expect(emitted).toEqual([assembled.attestation]);
    expect(assembled.attestation.protocol).toBe("omega-surface-parity-attestation/v1");
    expect(assembled.controllerOrigin).toBe("assembled");
  });

  it("forwards the sandbox factory and approval handler VERBATIM, never wrapped", () => {
    const assembled = assembleSurface(tuiBinding());
    expect(assembled.controller.runtime.sandboxFactory).toBe(SANDBOX_FACTORY);
    expect(assembled.controller.runtime.approveTool).toBe(APPROVE_TOOL);
  });

  it("attests a surface-owned controller instead of rebuilding one", () => {
    const owned = tuiSurfaceWayController();
    const base = tuiBinding();
    const assembled = assembleSurface({
      ...base,
      composition: { ...base.composition, controller: owned }
    });
    expect(assembled.controller).toBe(owned);
    expect(assembled.controllerOrigin).toBe("surface-owned");
  });

  it("refuses a binding that contradicts the controller it describes", () => {
    const owned = tuiSurfaceWayController();
    const base = tuiBinding();
    expect(() =>
      assembleSurface({
        ...base,
        composition: { ...base.composition, controller: owned },
        budget: { ...base.budget, maxTurns: 7 }
      })
    ).toThrow(/contradicts the controller it describes.*budget\.maxTurns/su);
  });

  it("does not upgrade a verifier the sandbox cannot actually stage", () => {
    // Managed's exact case: the profile declares executed-spec and passes a verifier sandbox that
    // has no isolated-attempt support, so core installs the always-accepting stub.
    const assembled = assembleSurface(managedFamilyBinding("review"));
    expect(assembled.attestation.facts.verifier).toEqual(
      knownSurfaceFact({
        mode: "executed-spec",
        isolationUnavailable: "abstain",
        implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
      })
    );
  });

  it("refuses a verifier substitution that tries to strengthen rather than weaken", () => {
    const base = tuiBinding();
    expect(() =>
      assertOmegaSurfaceBinding({
        ...base,
        composition: {
          ...base.composition,
          verifierSubstitution: {
            mode: "executed-spec" as unknown as "model-skeptic",
            implementationId: "claimed-docker-verifier",
            reason: "attempted upgrade"
          }
        }
      })
    ).toThrow(/may only weaken a verifier/u);
  });

  it("refuses a binding whose browser session contradicts its own origin policy", () => {
    const base = benchBinding();
    expect(() =>
      assertOmegaSurfaceBinding({
        ...base,
        browser: { ...base.browser, session: "daemon-owned" }
      })
    ).toThrow(/browser\.session and browser\.originPolicy contradict/u);
  });

  it("refuses a host-state-dependent tool inventory that names no source", () => {
    const base = benchBinding();
    expect(() =>
      assertOmegaSurfaceBinding({
        ...base,
        tools: { ...base.tools, reproducibility: "host-state-dependent" }
      })
    ).toThrow(/hostStateSources must name at least one source/u);
  });

  it("the organ-config override is load-bearing: dropping it changes the controller identity", () => {
    // Guards PROOF 1 against passing vacuously. If `resolvedRuntimeOrganConfigs` were ignored, the
    // fingerprint equality there would still hold and the TUI's manifest rewrite would be invisible.
    const { resolvedRuntimeOrganConfigs: _dropped, ...composition } = tuiBinding().composition;
    const withoutOverride = assembleSurface({ ...tuiBinding(), composition });
    expect(withoutOverride.controller.receipt.fingerprint).not.toBe(
      tuiSurfaceWayController().receipt.fingerprint
    );
    expect(
      withoutOverride.controller.receipt.identity.resolvedRuntime.organs.find(
        (organ) => organ.id === "adversarialVerify"
      )?.config
    ).not.toEqual(TUI_SKEPTIC_ORGAN_CONFIG);
  });

  it("refuses an organ-config override that names no active organ", () => {
    const base = tuiBinding();
    expect(() =>
      assembleSurface({
        ...base,
        composition: {
          ...base.composition,
          resolvedRuntimeOrganConfigs: { curiosity: { enabled: true } }
        }
      })
    ).toThrow(/names organs that are not active in this composition: curiosity/u);
  });

  it("reports unknown facts rather than refusing to assemble when the composition cannot be sealed", () => {
    const base = benchBinding();
    // A tool whose `execute` is a native function is not attestable
    // (`execution-composition-attestation.ts:627-631`), so the seal fails while the agent is fine.
    const unattestable: ToolDefinition = {
      ...fixtureTool("native_tool", "never"),
      execute: Math.max as unknown as ToolDefinition["execute"]
    };
    const assembled = assembleSurface({
      ...base,
      tools: { ...base.tools, inventory: [...BENCH_TOOLS, unattestable] }
    });
    expect(assembled.executionComposition).toBeUndefined();
    expect(assembled.attestation.facts.promptHash.known).toBe(false);
    expect(assembled.attestation.facts.toolInventoryHash.known).toBe(false);
    // The facts the binding establishes without the controller still stand.
    expect(assembled.attestation.facts.maxTurns).toEqual(knownSurfaceFact(10_000));
    expect(assembled.attestation.facts.browserOriginPolicy.known).toBe(true);
  });
});
