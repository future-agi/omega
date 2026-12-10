/**
 * WHO GETS A RUNTIME IDENTITY ON A WORKSPACE-BOUND MANAGED AGENT — the executor's own tenancy gate.
 *
 * `trustedWorkspaceRunContext` decides which account a workspace-bound drive runs AS, and therefore which
 * account- and workspace-scoped tools, memory buckets and ledgers the drive can touch. Before this file the
 * gate had NO test of its own: every one of its four refusals could be deleted and the suite stayed green,
 * while the product's cross-tenant safety rested on it. That is what this file fixes, and it is written as
 * a real drive of the real executor rather than a unit test of a private function, because the thing worth
 * asserting is the identity a TOOL is actually handed.
 *
 * THE DEFECT IT PINS OPEN (D-TEAM-AGENT). The account arm used to ask `accountId !== ctx.spec.accountId` for
 * every spec with a `workspaceId` — i.e. "is the proven caller the agent's own account?". For a spec that
 * declares `tenancy: "per-caller"` that contradicts `task-tenancy.ts`, which says in as many words that such
 * a spec's `accountId` is a CONTROL ACCOUNT and NOT a tenant. So every teammate of the account that created
 * a shared workspace-bound agent was admitted by the tenancy law at submit and then refused here with
 * `executor_failed`, and the managed-agent surfaces were a one-person feature inside a team.
 *
 * THE BOUNDARY IT PINS SHUT. Loosening a security predicate is only safe if the negatives are held by
 * something, so every one of them is asserted here on the SAME shared spec that the positive case runs on —
 * an unstamped caller, a BORROWED stamp naming someone other than the task's immutable owner, a
 * foreign-workspace caller, a caller with no workspace stamp at all, and a legacy record with no immutable
 * owner. `single-account` and undeclared specs are asserted to be byte-identical to their old behaviour, so
 * the loosening cannot be reached by simply not declaring a tenancy.
 */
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
import { ManagedAgentError } from "../errors.js";
import { createManagedAgentSpec } from "../spec.js";
import type { ManagedAgentTenancy } from "../task-tenancy.js";
import { createAgentLoopExecutor } from "./executor.js";
import type { JsonObject, MemoryEvent, ModelProvider, ToolDefinition } from "../../../index.js";

/** The account that CREATED the shared agent. Under `per-caller` it is a control account, not a tenant. */
const CONTROL_ACCOUNT = "account-team-control";
/** A teammate: a different account the product's workspace layer proved into the SAME workspace. */
const TEAMMATE_ACCOUNT = "account-team-member";
/** An account in another tenant entirely. Never admitted, by any path in this file. */
const FOREIGN_ACCOUNT = "account-other-tenant";
const AGENT_WORKSPACE = "workspace-team-shared";
const FOREIGN_WORKSPACE = "workspace-other-tenant";

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Every identity the runtime handed a tool on one drive. The observation channel for this whole file. */
interface ObservedIdentity {
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly metadata?: JsonObject;
}

function identityProbe(observed: ObservedIdentity[]): ToolDefinition {
  return {
    name: "identity_probe",
    description: "Report the runtime identity this drive was given.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: (_input, context) => {
      observed.push({
        ...(context.userId !== undefined ? { userId: context.userId } : {}),
        ...(context.workspaceId !== undefined ? { workspaceId: context.workspaceId } : {}),
        ...(context.metadata !== undefined ? { metadata: context.metadata } : {})
      });
      return { reported: true };
    }
  };
}

/** One tool call, then a final answer: enough to reach a tool handler and read its identity. */
function probeThenAnswerProvider(): ModelProvider {
  let call = 0;
  return {
    id: "workspace-identity-fixture-model",
    supports: ["text"],
    async generate() {
      call += 1;
      if (call === 1) {
        return {
          content: "",
          toolCalls: [{ id: "call-probe", name: "identity_probe", arguments: {} }],
          usage: { inputTokens: 4, outputTokens: 3 }
        };
      }
      return { content: "identity reported", usage: { inputTokens: 5, outputTokens: 2 } };
    }
  };
}

/**
 * Drive the real executor once and return either the tool-observed identity or the coded refusal.
 *
 * `stampedAccountId`/`stampedWorkspaceId` are the RESERVED trusted stamps the product's workspace layer
 * writes onto the durable task envelope; `ownerAccountId` is the task's immutable owner reduced from
 * `submitted`. They are set independently here precisely so a BORROWED stamp can be expressed.
 */
async function drive(input: {
  readonly tenancy?: ManagedAgentTenancy;
  readonly specWorkspaceId?: string;
  readonly ownerAccountId?: string;
  readonly stampedAccountId?: string;
  readonly stampedWorkspaceId?: string;
  readonly stampedTenancy?: string;
}): Promise<{ readonly ok: true; readonly identity: ObservedIdentity } | { readonly ok: false; readonly error: ManagedAgentError }> {
  const observed: ObservedIdentity[] = [];
  const executor = createAgentLoopExecutor({
    provider: probeThenAnswerProvider(),
    buildTools: () => [identityProbe(observed)]
  });
  const ctx = await context(input);
  try {
    const outcome = await executor.executeTask(ctx);
    expect(outcome.kind).toBe("completed");
    // A drive that completed without reaching the probe would make every positive assertion below vacuous.
    expect(observed).toHaveLength(1);
    return { ok: true, identity: observed[0]! };
  } catch (error) {
    expect(error).toBeInstanceOf(ManagedAgentError);
    expect(observed).toHaveLength(0);
    return { ok: false, error: error as ManagedAgentError };
  }
}

describe("workspace-bound managed run identity — the shared (per-caller) agent", () => {
  it("runs a TEAMMATE as themselves, which is the whole defect: the control account is not the tenant", async () => {
    const result = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: TEAMMATE_ACCOUNT,
      stampedAccountId: TEAMMATE_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE,
      stampedTenancy: "per-caller"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The identity is the TEAMMATE's own — never the control account. If this ever reads CONTROL_ACCOUNT,
    // one teammate's tools and memory are running as another's, which is the leak this shape exists to
    // prevent; and before the fix this drive threw instead of running at all.
    expect(result.identity.userId).toBe(TEAMMATE_ACCOUNT);
    expect(result.identity.userId).not.toBe(CONTROL_ACCOUNT);
    expect(result.identity.metadata).toMatchObject({
      workspaceTenancy: "per-caller",
      workspaceAuthorityId: AGENT_WORKSPACE
    });
  });

  it("still runs the CONTROL account as itself when the control account is the caller", async () => {
    const result = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: CONTROL_ACCOUNT,
      stampedAccountId: CONTROL_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE,
      stampedTenancy: "per-caller"
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.identity.userId).toBe(CONTROL_ACCOUNT);
  });

  it("REFUSES an unstamped caller rather than running it as the control account", async () => {
    const result = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: TEAMMATE_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("executor_failed");
    expect(result.error.message).toContain("names no caller account");
  });

  it("REFUSES a BORROWED stamp that names anyone other than the task's immutable owner", async () => {
    // The attack this closes: a stamp is only evidence about the task it was minted for. A stamp naming a
    // victim on a task owned by the attacker must not hand the attacker the victim's identity, nor the
    // reverse.
    const borrowed = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: FOREIGN_ACCOUNT,
      stampedAccountId: TEAMMATE_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE
    });

    expect(borrowed.ok).toBe(false);
    if (borrowed.ok) return;
    expect(borrowed.error.code).toBe("executor_failed");
    expect(borrowed.error.message).toContain("not its immutable owner");

    const reversed = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: TEAMMATE_ACCOUNT,
      stampedAccountId: FOREIGN_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE
    });

    expect(reversed.ok).toBe(false);
    if (reversed.ok) return;
    expect(reversed.error.message).toContain("not its immutable owner");
  });

  it("REFUSES a caller from a FOREIGN workspace, and one carrying no workspace stamp at all", async () => {
    const foreign = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: FOREIGN_ACCOUNT,
      stampedAccountId: FOREIGN_ACCOUNT,
      stampedWorkspaceId: FOREIGN_WORKSPACE
    });

    expect(foreign.ok).toBe(false);
    if (foreign.ok) return;
    expect(foreign.error.code).toBe("executor_failed");
    expect(foreign.error.message).toContain("workspace authority does not match");

    // Absence must never satisfy the workspace comparison — an id compared to nothing is not a match.
    const unscoped = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: TEAMMATE_ACCOUNT,
      stampedAccountId: TEAMMATE_ACCOUNT
    });

    expect(unscoped.ok).toBe(false);
    if (unscoped.ok) return;
    expect(unscoped.error.message).toContain("workspace authority does not match");
  });

  it("REFUSES a legacy record with no immutable owner, instead of trusting its stamp alone", async () => {
    // A task persisted before the tenancy law carries no `ownerAccountId`, so its stamp cannot be checked
    // against anything. Fail closed and make the customer resubmit, which is where the law names the tenant.
    const result = await drive({
      tenancy: "per-caller",
      specWorkspaceId: AGENT_WORKSPACE,
      stampedAccountId: TEAMMATE_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("not its immutable owner");
  });
});

describe("workspace-bound managed run identity — the arms that did NOT move", () => {
  it("keeps refusing a foreign caller on a SINGLE-ACCOUNT spec, with the original refusal", async () => {
    const result = await drive({
      tenancy: "single-account",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: FOREIGN_ACCOUNT,
      stampedAccountId: FOREIGN_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("executor_failed");
    expect(result.error.message).toBe("Managed task account authority does not match its workspace-bound agent.");
  });

  it("keeps refusing a foreign caller on an UNDECLARED spec — absence is not a per-caller declaration", async () => {
    // The one way to reach the loosened arm is an EXPLICIT `per-caller` declaration on the spec the host is
    // executing. A spec that declares nothing must not fall into it by having nothing.
    const result = await drive({
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: FOREIGN_ACCOUNT,
      stampedAccountId: FOREIGN_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toBe("Managed task account authority does not match its workspace-bound agent.");
  });

  it("never consults the CALLER-supplied tenancy stamp to decide whether to loosen", async () => {
    // `workspaceTenancy` travels in task metadata. A caller who could loosen the gate by claiming
    // `per-caller` on a single-account spec would have found a one-field bypass of the whole boundary.
    const result = await drive({
      tenancy: "single-account",
      specWorkspaceId: AGENT_WORKSPACE,
      ownerAccountId: FOREIGN_ACCOUNT,
      stampedAccountId: FOREIGN_ACCOUNT,
      stampedWorkspaceId: AGENT_WORKSPACE,
      stampedTenancy: "per-caller"
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toBe("Managed task account authority does not match its workspace-bound agent.");
  });

  it("leaves a spec with NO workspace binding entirely alone", async () => {
    // No `spec.workspaceId` means no workspace tenancy to prove, which is every operator, benchmark and
    // single-tenant agent in the repository. The gate must not invent a requirement for them.
    const result = await drive({ ownerAccountId: CONTROL_ACCOUNT });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.identity.userId).toBeUndefined();
  });
});

async function context(input: {
  readonly tenancy?: ManagedAgentTenancy;
  readonly specWorkspaceId?: string;
  readonly ownerAccountId?: string;
  readonly stampedAccountId?: string;
  readonly stampedWorkspaceId?: string;
  readonly stampedTenancy?: string;
}): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-workspace-identity-"));
  scratchDirs.push(rootDir);
  const task = taskRecord(input);
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Shared Team Agent",
    purpose: "Serve a team through one shared managed agent.",
    accountId: CONTROL_ACCOUNT,
    ...(input.tenancy !== undefined ? { tenancy: input.tenancy } : {}),
    ...(input.specWorkspaceId !== undefined ? { workspaceId: input.specWorkspaceId } : {}),
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-team-shared",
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
    deployment: { processId: "process-team-shared", version: 1 },
    workspace: {
      id: "sandbox-workspace-team-shared",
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
    recallMemory: async (recall) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-07-23T00:00:00.000Z",
      tokenBudget: recall?.tokenBudget ?? 1024,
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

function taskRecord(input: {
  readonly ownerAccountId?: string;
  readonly stampedAccountId?: string;
  readonly stampedWorkspaceId?: string;
  readonly stampedTenancy?: string;
}): ManagedTaskRecord {
  const metadata: JsonObject = {
    ...(input.stampedAccountId !== undefined ? { workspaceAccountId: input.stampedAccountId } : {}),
    ...(input.stampedWorkspaceId !== undefined ? { workspaceId: input.stampedWorkspaceId } : {}),
    ...(input.stampedTenancy !== undefined ? { workspaceTenancy: input.stampedTenancy } : {})
  };
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: "task-team-shared",
    agentId: "managed-team-shared-agent",
    ...(input.ownerAccountId !== undefined ? { ownerAccountId: input.ownerAccountId } : {}),
    title: "Shared team agent fixture",
    status: "running",
    input: { kind: "agent-goal", goal: "Report the runtime identity." },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: "tree-team-shared",
      rootTaskId: "task-team-shared",
      nodeId: "root",
      kind: "root",
      depth: 0,
      childOrdinal: 0,
      path: ["root"]
    },
    createdAt: "2026-07-23T00:00:00.000Z",
    updatedAt: "2026-07-23T00:00:00.000Z",
    stepResults: [],
    spend: { costUsd: 0, tokens: 0 },
    ...(Object.keys(metadata).length > 0 ? { metadata } : {})
  } as unknown as ManagedTaskRecord;
}
