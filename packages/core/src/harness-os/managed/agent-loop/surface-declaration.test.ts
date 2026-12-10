// Managed attests. This file exists to hold the one claim the whole dependency-direction change was
// made for: the surface the product sells now emits the same `SurfaceParityAttestation` the TUI and
// the benchmark arm do, from inside `@omega/core`, where `assembleSurface` can never be called.
//
// It also pins the two facts that used to be invisible: what the managed sandbox REFUSES (nothing —
// `rm` runs), and WHICH verifier actually ran.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  MANAGED_AGENT_GOAL_EXECUTION_COMPOSITION_SURFACE,
  createAgentLoopExecutor
} from "./executor.js";
import {
  OMEGA_MANAGED_CONTAINER_EXECUTED_VERIFIER_IMPLEMENTATION
} from "./sandbox-adapter.js";
import {
  createManagedSurfaceDeclaration,
  managedSandboxRestrictions,
  managedVerifierIdentity
} from "./surface-declaration.js";
import { OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE } from "../../../surface-parity-attestation.js";
import type {
  MemoryEvent,
  ModelProvider,
  SurfaceParityAttestation
} from "../../../index.js";

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const provider: ModelProvider = {
  id: "managed-surface-fixture-model",
  supports: ["text"],
  async generate() {
    return { content: "managed surface fixture completed", usage: { inputTokens: 3, outputTokens: 2 } };
  }
};

describe("managed supplies a surface declaration and therefore attests", () => {
  it("emits a surface parity attestation for a real agent-goal drive", async () => {
    const observed: SurfaceParityAttestation[] = [];
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [],
      onSurfaceParityAttestation: (attestation) => observed.push(attestation)
    });
    const ctx = await agentGoalContext();

    const outcome = await executor.executeTask(ctx);

    expect(outcome.kind).toBe("completed");
    expect(observed).toHaveLength(1);
    const attestation = observed[0] as SurfaceParityAttestation;
    expect(attestation.surface.id).toBe(
      MANAGED_AGENT_GOAL_EXECUTION_COMPOSITION_SURFACE.surfaceName
    );
    // Sealed from the LIVE controller, not declared from a literal.
    expect(attestation.source).toMatchObject({
      kind: "execution-composition",
      canonicality: "canonical",
      executionId: ctx.task.id
    });
    // The five composition-derived facts are established.
    expect(attestation.facts.promptHash.known).toBe(true);
    expect(attestation.facts.toolInventoryHash.known).toBe(true);
    expect(attestation.facts.approvalMode).toEqual({ known: true, value: "deny" });
    expect(attestation.facts.sandboxClass.known).toBe(true);
    expect(attestation.facts.memoryMode.known).toBe(true);
    // And the six the composition identity cannot express.
    expect(attestation.facts.maxTurns.known).toBe(true);
    expect(attestation.facts.organPosture).toEqual({ known: true, value: "lean" });
    expect(attestation.facts.browserOriginPolicy).toEqual({
      known: true,
      value: { kind: "no-browser" }
    });
  });

  it("still attests when the host wires nothing: production is not conditional on delivery", async () => {
    // No `onSurfaceParityAttestation`, no `hostSurfaceDeclaration`. The drive must still succeed and
    // must still have BUILT the attestation — invariant 1 is structural, not opt-in. A throw inside
    // the attestor would surface here as a failed drive.
    const executor = createAgentLoopExecutor({ provider, buildTools: () => [] });
    const outcome = await executor.executeTask(await agentGoalContext());
    expect(outcome.kind).toBe("completed");
  });

  it("reports the host-owned facts as UNKNOWN with reasons rather than guessing them", async () => {
    const declaration = createManagedSurfaceDeclaration({
      surfaceId: "managed-agent-goal",
      sandboxKind: "local",
      isolatedVerifierAttemptSupported: false,
      organs: undefined,
      maxTurns: 16,
      // A browser tool is mounted, so `no-browser` would be a lie and `unrestricted` would be a guess
      // at the OPPOSITE of the managed fail-closed default.
      mountedToolNames: ["browser_navigate", "shell"]
    });
    expect(declaration.browserOriginPolicy.known).toBe(false);
    if (declaration.browserOriginPolicy.known) return;
    expect(declaration.browserOriginPolicy.reason).toContain("allowedOrigins");
    expect(declaration.societyMode?.known).toBe(false);
  });

  it("lets the host SHARPEN an unobservable fact and never overwrite an observed one", () => {
    const declaration = createManagedSurfaceDeclaration({
      surfaceId: "managed-agent-goal",
      sandboxKind: "container",
      isolatedVerifierAttemptSupported: true,
      organs: undefined,
      maxTurns: 16,
      mountedToolNames: ["browser_navigate"],
      hostDeclaration: {
        // The real managed authored-agent default: fail-closed, every navigation denied.
        browserOriginPolicy: { known: true, value: { kind: "allowlist", origins: [] } },
        societyMode: { known: true, value: "off" }
      }
    });
    expect(declaration.browserOriginPolicy).toEqual({
      known: true,
      value: { kind: "allowlist", origins: [] }
    });
    // Observed facts are untouched by the host declaration.
    expect(declaration.sandboxRestrictions).toEqual({
      known: true,
      value: managedSandboxRestrictions({ sandboxKind: "container" })
    });
  });

  it("refuses a host society claim that contradicts a mounted delegate_to_society tool", () => {
    const declaration = createManagedSurfaceDeclaration({
      surfaceId: "managed-agent-goal",
      sandboxKind: "local",
      isolatedVerifierAttemptSupported: false,
      organs: undefined,
      maxTurns: 16,
      mountedToolNames: ["delegate_to_society"],
      hostDeclaration: { societyMode: { known: true, value: "off" } }
    });
    // Proof outranks a declaration: the field is dropped so the projection derives `delegate-tool`
    // from the mounted inventory rather than believing a surface that said "off".
    expect(declaration.societyMode).toBeUndefined();
  });
});

describe("what the managed sandbox actually refuses", () => {
  it("declares an EMPTY denylist, which is the fact that makes rm invert between surfaces", () => {
    // MEASURED (an rm probe driven on both surfaces): the victim file survives
    // under the TUI policy and is DELETED under managed. Both report the same `sandboxClass`.
    const restrictions = managedSandboxRestrictions({ sandboxKind: "local" });
    expect(restrictions.commandDenylist).toEqual([]);
    expect(restrictions.forbiddenPaths).toEqual([]);
    expect(restrictions.inheritEnv).toBe(false);
    expect(restrictions.confineShell).toBe("off");
  });

  it("separates a container task from a local one, which is a real confinement difference", () => {
    expect(managedSandboxRestrictions({ sandboxKind: "container" }).confineShell).toBe("required");
    expect(managedSandboxRestrictions({ sandboxKind: "local" }).confineShell).toBe("off");
  });
});

describe("which verifier actually ran", () => {
  it("reports NONE when the host wired no organs", () => {
    expect(
      managedVerifierIdentity({ organs: undefined, isolatedVerifierAttemptSupported: false })
    ).toEqual({
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: "not-applicable"
    });
  });

  it("reports the UNAVAILABLE identity for an executed-spec verifier with no isolated attempt", () => {
    // This is managed's real case on a local sandbox: `runtime.ts` installs the always-accepting
    // verdict stub. Reporting the profile's `executed_spec` identity here would name a verifier that
    // never ran, which is the exact laundering this fact exists to stop.
    const identity = managedVerifierIdentity({
      organs: { adversarialVerify: { mode: "executed_spec", maxRetries: 1 } },
      isolatedVerifierAttemptSupported: false
    });
    expect(identity).toEqual({
      mode: "executed-spec",
      isolationUnavailable: "block",
      implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
    });
  });

  it("names the managed container implementation, which is NOT core's Docker one", () => {
    const identity = managedVerifierIdentity({
      organs: { adversarialVerify: { mode: "executed_spec", maxRetries: 1, isolationUnavailable: "abstain" } },
      isolatedVerifierAttemptSupported: true
    });
    expect(identity).toEqual({
      mode: "executed-spec",
      isolationUnavailable: "abstain",
      implementationId: OMEGA_MANAGED_CONTAINER_EXECUTED_VERIFIER_IMPLEMENTATION
    });
    // Different code from the TUI's verifier, and now expressible. Before this, no attestation field
    // could say so and the two compared equal.
    expect(identity.implementationId).not.toBe("omega-core-docker-workspace-snapshot/v1");
  });

  it("keeps a model verifier distinguishable from an executed one", () => {
    const identity = managedVerifierIdentity({
      organs: { adversarialVerify: { verifier: { async verify() { throw new Error("unused"); } }, maxRetries: 1 } },
      isolatedVerifierAttemptSupported: true
    });
    expect(identity.mode).toBe("model-skeptic");
    expect(identity.isolationUnavailable).toBe("not-applicable");
    expect(identity.implementationId).toContain("managed-host-organs");
  });
});

async function agentGoalContext(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-surface-"));
  scratchDirs.push(rootDir);
  const task = taskRecord({ kind: "agent-goal", goal: "Return the fixture answer." });
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Surface Fixture Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-fixture",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-managed-surface-fixture",
      scope: "process",
      agentId: task.agentId
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" }
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    workspace: {
      id: "workspace-managed-surface-fixture",
      rootDir,
      providerId: "local-fixture",
      createdAt: "2026-07-23T00:00:00.000Z"
    },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-07-23T00:00:00.000Z",
      tokenBudget: input?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

function taskRecord(input: ManagedTaskRecord["input"]): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: `managed-surface-task-${input.kind}`,
    agentId: "managed-surface-fixture-agent",
    title: "Managed surface fixture",
    status: "running",
    input,
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: `tree-${input.kind}`,
      rootTaskId: `managed-surface-task-${input.kind}`,
      nodeId: "root",
      kind: "root",
      depth: 0,
      dependencies: []
    },
    cursor: 0,
    approvedStepIndexes: [],
    stepResults: [],
    approvals: [],
    spend: { costUsd: 0, tokens: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}
