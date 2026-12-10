// Every refusal rule of assertOmegaSurfaceBinding, one mutation of a known-GOOD binding at a time.
// The good binding must pass (so a refusal below is caused by the one edit, not by a broken base),
// and the same binding must still ASSEMBLE after validation, so the validator is not a decoy.
import { describe, expect, it } from "vitest";
import { OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID, type ModelProvider, type Sandbox, type SandboxFactory, type ToolDefinition } from "@omega/core";
import { assembleSurface } from "./assemble-surface.js";
import { BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE, benchBrowserOriginPolicy } from "./bench-surface-attestation.js";
import { fullProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";
import { OMEGA_SURFACE_BINDING_PROTOCOL, type OmegaSurfaceBinding } from "./surface-binding.js";
import { assertOmegaSurfaceBinding } from "./surface-binding-validation.js";
import { surfaceOrganPostureFromWiring } from "./surface-organ-posture.js";
import { knownSurfaceFact } from "./surface-parity-attestation.js";

const PROVIDER: ModelProvider = { id: "fixture-model", supports: ["text"], async generate() { return { content: "x" }; } };
const FACTORY: SandboxFactory = () => ({ mode: "local", run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), readFile: async () => "", writeFile: async () => {}, listFiles: async () => [], deleteFile: async () => {} }) as unknown as Sandbox;
const TOOLS: ToolDefinition[] = ["file_read", "file_write"].map((name) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { approval: { mode: "never", reason: "fixture" } },
  execute: () => ({ ok: true })
}));

function good(): OmegaSurfaceBinding {
  const profile = fullProfile();
  const composition = createHarnessRuntimeComposition({ profile });
  const instructions = composition.composeInstructions("You are Omega.");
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
      organProfileId: OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
      organPosture: surfaceOrganPostureFromWiring({ organs: undefined, decidedBy: "test" }),
      resolvedRuntimeSource: "runtime-default",
      rsi: { enabled: false, state: { mode: "not-mounted-in-agent-harness-composition" } }
    },
    prompt: { instructions, segments: [{ id: "base", chars: instructions.length, dispatchVarying: false }], completionInstructionsApplied: true },
    tools: { inventory: TOOLS, reproducibility: "deterministic", hostStateSources: [] },
    browser: { originPolicy: benchBrowserOriginPolicy([]), session: "none", egressEnforcement: "none", approvalShortCircuit: false },
    sandbox: {
      factory: FACTORY,
      kind: "runtime-sandbox-factory",
      identityFacts: { mode: "local", hostSuppliedSandboxFactory: false, isolatedVerifierAttemptAvailable: false },
      restrictions: { commandDenylist: [], forbiddenPaths: [], inheritEnv: true, confineShell: "off" },
      isolatedVerifierAttemptSupported: false,
      ephemerality: "ephemeral",
      disposeAfterRun: true
    },
    approval: { mode: "deny", riskThreshold: "high", posture: "auto-approve", transport: "none", toolApprovalModes: { file_read: "never", file_write: "never" }, policyMode: "none" },
    model: {
      providers: [PROVIDER],
      agentModel: PROVIDER.id,
      route: { providerId: PROVIDER.id, agentModel: PROVIDER.id, injectedProvider: true, requestedModelSpec: null, spendBudgeted: false },
      midTurnFailover: false
    },
    budget: { maxTurns: 10, toolConcurrency: 2, budgetMode: "unbounded" },
    memory: { mode: "in-memory", durability: "none", promptInjection: "none", toolLevelRecall: false, contextFacts: { mode: "fresh-per-task", durableMindMounted: false } },
    society: { mode: "off", executesInsideController: false, declaration: { mechanism: "harness-orchestrated/v1", mode: "off", maxPeerRounds: null } },
    lifecycle: {}
  } as OmegaSurfaceBinding;
}

type Edit = (b: any) => void;
const REFUSALS: ReadonlyArray<readonly [string, Edit, RegExp]> = [
  ["null binding", () => {}, /must be an object/],
  ["wrong protocol", (b) => { b.protocol = "nope/v0"; }, /protocol must be/],
  ["blank executionId", (b) => { b.executionId = "  "; }, /executionId must be a normalized/],
  ["padded executionId", (b) => { b.executionId = " a"; }, /executionId must be a normalized/],
  ["empty surface.id", (b) => { b.surface.id = ""; }, /surface\.id/],
  ["empty presentationMode", (b) => { b.surface.presentationMode = ""; }, /presentationMode/],
  ["empty transportMode", (b) => { b.surface.transportMode = ""; }, /transportMode/],
  ["empty agentId", (b) => { b.surface.agentId = ""; }, /agentId/],
  ["empty agentName", (b) => { b.surface.agentName = ""; }, /agentName/],
  ["empty organProfileId", (b) => { b.composition.organProfileId = ""; }, /organProfileId/],
  ["non-record organPosture", (b) => { b.composition.organPosture = null; }, /organPosture must be a resolution record/],
  ["bad posture", (b) => { b.composition.organPosture.posture = "medium"; }, /posture must be flagship or lean/],
  ["bad posture source", (b) => { b.composition.organPosture.source = "vibes"; }, /source must be flag, env/],
  ["bad surfaceDefault", (b) => { b.composition.organPosture.surfaceDefault = "x"; }, /surfaceDefault must be/],
  ["posture without reason", (b) => { b.composition.organPosture.reason = ""; }, /organPosture\.reason/],
  ["bad resolvedRuntimeSource", (b) => { b.composition.resolvedRuntimeSource = "magic"; }, /resolvedRuntimeSource must be/],
  ["rsi not a record", (b) => { b.composition.rsi = null; }, /rsi must declare/],
  ["rsi.enabled not boolean", (b) => { b.composition.rsi = { enabled: "yes", state: {} }; }, /rsi must declare/],
  ["organ configs without composition source", (b) => { b.composition.resolvedRuntimeOrganConfigs = {}; }, /requires resolvedRuntimeSource "composition"/],
  ["empty instructions", (b) => { b.prompt.instructions = ""; }, /prompt\.instructions/],
  ["segments not array", (b) => { b.prompt.segments = "x"; }, /segments must be an array/],
  ["segment without id", (b) => { b.prompt.segments = [{ id: "", chars: 1, dispatchVarying: false }]; }, /segments\[\]\.id/],
  ["negative chars", (b) => { b.prompt.segments[0].chars = -1; }, /chars must be a non-negative integer/],
  ["fractional chars", (b) => { b.prompt.segments[0].chars = 1.5; }, /chars must be a non-negative integer/],
  ["dispatchVarying not boolean", (b) => { b.prompt.segments[0].dispatchVarying = 1; }, /dispatchVarying must be boolean/],
  ["completionInstructionsApplied not boolean", (b) => { b.prompt.completionInstructionsApplied = "y"; }, /completionInstructionsApplied/],
  ["tools.inventory not array", (b) => { b.tools.inventory = null; }, /tools\.inventory must be an array/],
  ["duplicate tool names", (b) => { b.tools.inventory = [b.tools.inventory[0], b.tools.inventory[0]]; }, /duplicate names/],
  ["unnamed tool", (b) => { b.tools.inventory = [{ name: "" }]; }, /tools\.inventory\[\]\.name/],
  ["bad reproducibility", (b) => { b.tools.reproducibility = "random"; }, /reproducibility must be/],
  ["hostStateSources not array", (b) => { b.tools.hostStateSources = "x"; }, /hostStateSources must be an array/],
  ["host-state-dependent without sources", (b) => { b.tools.reproducibility = "host-state-dependent"; }, /must name at least one source/],
  ["deterministic with sources", (b) => { b.tools.hostStateSources = ["env"]; }, /must be empty when the inventory is deterministic/],
  ["bad browser.session", (b) => { b.browser.session = "tab"; }, /browser\.session must be/],
  ["bad egressEnforcement", (b) => { b.browser.egressEnforcement = "x"; }, /egressEnforcement must be/],
  ["approvalShortCircuit not boolean", (b) => { b.browser.approvalShortCircuit = 0; }, /approvalShortCircuit must be boolean/],
  ["originPolicy not a record", (b) => { b.browser.originPolicy = null; }, /originPolicy must be a known\/unknown record/],
  ["session none but browsing policy", (b) => { b.browser.originPolicy = knownSurfaceFact({ kind: "unrestricted" }); }, /contradict each other/],
  ["sandbox.factory not function", (b) => { b.sandbox.factory = {}; }, /sandbox\.factory must be a function/],
  ["empty sandbox.kind", (b) => { b.sandbox.kind = ""; }, /sandbox\.kind/],
  ["denylist not array", (b) => { b.sandbox.restrictions.commandDenylist = "rm"; }, /must be arrays/],
  ["forbiddenPaths not array", (b) => { b.sandbox.restrictions.forbiddenPaths = null; }, /must be arrays/],
  ["inheritEnv not boolean", (b) => { b.sandbox.restrictions.inheritEnv = "yes"; }, /inheritEnv must be boolean/],
  ["bad confineShell", (b) => { b.sandbox.restrictions.confineShell = "maybe"; }, /confineShell must be/],
  ["disposeAfterRun not boolean", (b) => { b.sandbox.disposeAfterRun = 1; }, /disposeAfterRun must be boolean/],
  ["isolatedVerifierAttemptSupported not boolean", (b) => { b.sandbox.isolatedVerifierAttemptSupported = "y"; }, /isolatedVerifierAttemptSupported must be boolean/],
  ["isolated attempt without factory", (b) => { b.sandbox.isolatedVerifierAttemptSupported = true; }, /requires an isolatedVerifierFactory/],
  ["bad ephemerality", (b) => { b.sandbox.ephemerality = "forever"; }, /ephemerality must be/],
  ["bad approval.mode", (b) => { b.approval.mode = "auto"; }, /approval\.mode must be deny or require-approval/],
  ["require-approval without handler", (b) => { b.approval.mode = "require-approval"; }, /needs an approveTool handler/],
  ["empty riskThreshold", (b) => { b.approval.riskThreshold = ""; }, /riskThreshold/],
  ["empty approval.posture", (b) => { b.approval.posture = ""; }, /approval\.posture/],
  ["empty policyMode", (b) => { b.approval.policyMode = ""; }, /policyMode/],
  ["bad transport", (b) => { b.approval.transport = "carrier-pigeon"; }, /transport must be/],
  ["toolApprovalModes null", (b) => { b.approval.toolApprovalModes = null; }, /toolApprovalModes must be a record/],
  ["no providers", (b) => { b.model.providers = []; }, /at least one provider/],
  ["empty agentModel", (b) => { b.model.agentModel = ""; }, /model\.agentModel/],
  ["agentModel not among providers", (b) => { b.model.agentModel = "other"; }, /not among the bound providers/],
  ["midTurnFailover not boolean", (b) => { b.model.midTurnFailover = 0; }, /midTurnFailover must be boolean/],
  ["negative maxTurns", (b) => { b.budget.maxTurns = -1; }, /maxTurns must be a non-negative safe integer/],
  ["zero toolConcurrency", (b) => { b.budget.toolConcurrency = 0; }, /toolConcurrency must be a positive safe integer/],
  ["empty budgetMode", (b) => { b.budget.budgetMode = ""; }, /budgetMode/],
  ["empty memory.mode", (b) => { b.memory.mode = ""; }, /memory\.mode/],
  ["empty memory.durability", (b) => { b.memory.durability = ""; }, /memory\.durability/],
  ["verifier substitution upgrade", (b) => { b.composition.verifierSubstitution = { mode: "executed-spec", implementationId: "i", reason: "r" }; }, /may only weaken a verifier/],
  ["verifier substitution without id", (b) => { b.composition.verifierSubstitution = { mode: "none", implementationId: "", reason: "r" }; }, /implementationId/],
  ["verifier substitution without reason", (b) => { b.composition.verifierSubstitution = { mode: "model-skeptic", implementationId: "i", reason: "" }; }, /verifierSubstitution\.reason/]
];

describe("assertOmegaSurfaceBinding", () => {
  it("accepts the known-good binding, returns it unchanged, and it assembles", () => {
    const binding = good();
    expect(assertOmegaSurfaceBinding(binding)).toBe(binding);
    expect(assembleSurface(good()).attestation).toBeDefined();
  });

  it("accepts the legal weakening substitutions and a legal browsing session", () => {
    for (const mode of ["none", "model-skeptic"] as const) {
      const b: any = good();
      b.composition.verifierSubstitution = { mode, implementationId: "impl", reason: "documented" };
      expect(() => assertOmegaSurfaceBinding(b)).not.toThrow();
    }
    const withApproval: any = good();
    withApproval.approval.mode = "require-approval";
    withApproval.approval.approveTool = async () => ({ approved: true });
    expect(() => assertOmegaSurfaceBinding(withApproval)).not.toThrow();
  });

  for (const [label, edit, pattern] of REFUSALS) {
    it(`refuses: ${label}`, () => {
      if (label === "null binding") {
        expect(() => assertOmegaSurfaceBinding(null as never)).toThrow(pattern);
        return;
      }
      const b: any = good();
      b.composition.organPosture = { ...b.composition.organPosture };
      edit(b);
      expect(() => assertOmegaSurfaceBinding(b)).toThrow(TypeError);
      expect(() => assertOmegaSurfaceBinding(b)).toThrow(pattern);
    });
  }
});
