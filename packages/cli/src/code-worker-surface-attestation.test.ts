// The code-worker surface's attestation, held to its own claims:
//   1. a run carries its attestation (result AND error path), with all eleven facts TRUE of the
//      composition that ran — including the ones the audit named as invisible (the deny-approval
//      posture, the lean organ wiring, the pattern-based sandbox refusals);
//   2. the verifier identity follows the run's actual `adversarialVerify` branch, never a label;
//   3. an injected sandbox factory makes the restrictions honestly `unknown`, never a guess.

import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  type AdversarialVerifyRuntimeOptions,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse
} from "@omega/core";
import {
  CodeWorkerChatRuntimeError,
  runCodeWorkerChatRuntime
} from "./code-worker-chat-runtime.js";
import {
  CODE_WORKER_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID,
  CODE_WORKER_NO_VERIFIER_IMPLEMENTATION_ID,
  CODE_WORKER_SURFACE_DESCRIPTOR,
  codeWorkerChatOrganProfileId,
  codeWorkerSandboxRestrictions,
  codeWorkerVerifierIdentity
} from "./code-worker-surface-attestation.js";

const SANDBOX_ROOT = "/tmp/omega-code-worker-attestation-test";

function agent(model: string, tools: readonly string[]): AgentSpec {
  return {
    id: "omega-code-worker",
    name: "Omega Code Worker",
    instructions: "Use terminal tools.",
    model,
    tools: [...tools]
  };
}

describe("codeWorkerVerifierIdentity (read off the wiring branch)", () => {
  it("names none when no verifier is wired", () => {
    expect(codeWorkerVerifierIdentity(undefined)).toEqual({
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: CODE_WORKER_NO_VERIFIER_IMPLEMENTATION_ID
    });
  });

  it("names the unavailable stub for executed-spec without an isolated sandbox", () => {
    const executed: AdversarialVerifyRuntimeOptions = { mode: "executed_spec", maxRetries: 8 };
    expect(codeWorkerVerifierIdentity(executed)).toEqual({
      mode: "executed-spec",
      isolationUnavailable: "block",
      implementationId: "omega-executed-verifier/unavailable/v1"
    });
  });

  it("names this surface's model-skeptic construction for the skeptic branch", () => {
    const skeptic = {
      verifier: { verify: async () => ({ verdict: "pass" as const }) },
      maxRetries: 2
    } as unknown as AdversarialVerifyRuntimeOptions;
    expect(codeWorkerVerifierIdentity(skeptic)).toEqual({
      mode: "model-skeptic",
      isolationUnavailable: "not-applicable",
      implementationId: CODE_WORKER_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID
    });
  });
});

describe("codeWorkerSandboxRestrictions / codeWorkerChatOrganProfileId", () => {
  it("states the pattern refusals and nothing else", () => {
    expect(
      codeWorkerSandboxRestrictions({
        inheritEnv: false,
        requireApprovalFor: ["git push", "rm -rf", "sudo", "curl *|*sh", "wget *|*sh"]
      })
    ).toEqual({
      commandDenylist: ["git push", "rm -rf", "sudo", "curl *|*sh", "wget *|*sh"],
      forbiddenPaths: [],
      inheritEnv: false,
      confineShell: "off"
    });
  });

  it("names the organ composition stably", () => {
    expect(codeWorkerChatOrganProfileId({})).toBe("code-worker-lean/v1");
    expect(codeWorkerChatOrganProfileId({ rotDetector: {} })).toBe("code-worker-organs/v1");
    expect(codeWorkerChatOrganProfileId({ toolForgeEngine: {} })).toBe("code-worker-organs+forge/v1");
  });
});

describe("a code-worker run attests", () => {
  it("carries all eleven TRUE facts on the result", async () => {
    const provider = new EchoModelProvider();
    const result = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Say omega.",
      sandboxRoot: SANDBOX_ROOT,
      provider,
      agent: agent(provider.id, []),
      env: {}
    });

    const attestation = result.surfaceParity;
    expect(attestation).toBeDefined();
    expect(attestation!.surface).toEqual(CODE_WORKER_SURFACE_DESCRIPTOR);
    expect(attestation!.source.kind).toBe("execution-composition");
    expect(attestation!.source.canonicality).toBe("canonical");
    for (const [fact, value] of Object.entries(attestation!.facts)) {
      expect((value as { known: boolean }).known, `${fact} must be established`).toBe(true);
    }
    // --minimal: no organs, no verifier, deny posture, the default command-approval patterns.
    expect(attestation!.facts.organPosture).toEqual({ known: true, value: "lean" });
    expect(attestation!.facts.verifier).toEqual({
      known: true,
      value: {
        mode: "none",
        isolationUnavailable: "not-applicable",
        implementationId: CODE_WORKER_NO_VERIFIER_IMPLEMENTATION_ID
      }
    });
    expect(attestation!.facts.approvalMode).toEqual({ known: true, value: "deny" });
    expect(attestation!.facts.maxTurns).toEqual({ known: true, value: 1_000 });
    // The default command-approval patterns, in the constructor's canonical (sorted) order.
    expect(attestation!.facts.sandboxRestrictions).toEqual({
      known: true,
      value: {
        commandDenylist: ["curl *|*sh", "git push", "rm -rf", "sudo", "wget *|*sh"],
        forbiddenPaths: [],
        inheritEnv: false,
        confineShell: "auto" // `--confine-shell`, default `auto` (audit L05-F18)
      }
    });
    expect(attestation!.facts.societyMode).toEqual({ known: true, value: "off" });
    expect(attestation!.facts.browserOriginPolicy).toEqual({ known: true, value: { kind: "no-browser" } });
    expect(attestation!.facts.memoryMode).toEqual({ known: true, value: "in-memory" });
  });

  it("names the unavailable executed-spec stub when --executed-verify is asked for", async () => {
    // Asking for executed-spec verification WITHOUT an isolated sandbox is a fail-closed
    // configuration by design: the runtime records `verificationUnavailable: isolated_attempt`,
    // the declared `block` posture refuses to accept, and the run exhausts its retries. The
    // attestation on the ERROR says exactly that truth — which is the point of carrying it there.
    const provider = new EchoModelProvider();
    const error = await runCodeWorkerChatRuntime({
      args: ["--minimal", "--executed-verify"],
      task: "Say omega.",
      sandboxRoot: SANDBOX_ROOT,
      provider,
      agent: agent(provider.id, []),
      env: {}
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CodeWorkerChatRuntimeError);
    const attestation = (error as CodeWorkerChatRuntimeError).surfaceParity;
    expect(attestation).toBeDefined();
    expect(attestation!.facts.verifier).toEqual({
      known: true,
      value: {
        mode: "executed-spec",
        isolationUnavailable: "block",
        implementationId: "omega-executed-verifier/unavailable/v1"
      }
    });
    expect((error as CodeWorkerChatRuntimeError).message).toContain("verification");
  });

  it("reports an injected sandbox factory's restrictions as unknown, never guessed", async () => {
    const { LocalSandbox } = await import("@omega/core");
    const provider = new EchoModelProvider();
    const result = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Say omega.",
      sandboxRoot: SANDBOX_ROOT,
      provider,
      agent: agent(provider.id, []),
      env: {},
      sandboxFactory: () => new LocalSandbox({ mode: "local", root: SANDBOX_ROOT })
    });
    const restrictions = result.surfaceParity!.facts.sandboxRestrictions;
    expect(restrictions.known).toBe(false);
    if (!restrictions.known) {
      expect(restrictions.reason).toContain("injected by the caller");
    }
  });

  it("attaches the attestation to the error when the run fails", async () => {
    const provider: ModelProvider = {
      id: "failing-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        throw new Error("provider is down");
      }
    };
    const error = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Say omega.",
      sandboxRoot: SANDBOX_ROOT,
      provider,
      agent: agent(provider.id, []),
      env: {}
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CodeWorkerChatRuntimeError);
    expect((error as CodeWorkerChatRuntimeError).surfaceParity).toBeDefined();
    expect((error as CodeWorkerChatRuntimeError).surfaceParity!.surface.id).toBe("local-code-worker");
  });
});
