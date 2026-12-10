import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedModel, functionModel } from "../../../testing/scripted-model.js";
import type { MemoryEvent, SkillManifest, ToolDefinition } from "../../../index.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createAgentLoopExecutor, defaultBuildAgentSpec } from "./executor.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
const selected: SkillManifest = { name: "tenant.skill@7", version: "7", description: "Selected skill", instructions: "EXACT-SELECTED-SKILL-INSTRUCTIONS" };

describe("managed skill execution", () => {
  it("sends the selected immutable revision through the real runtime SkillRegistry", async () => {
    const provider = scriptedModel({ turns: [{ content: "Answer with selected guidance.", usage }] });
    const external = { ...selected };
    const resolveSkills = vi.fn((spec, context) => {
      expect(spec).toBe(context.spec);
      expect(spec.accountId).toBe("account-a");
      expect(spec.orgId).toBe("org-a");
      expect(spec.workspaceId).toBe("workspace-a");
      return [external];
    });
    const outcome = await createAgentLoopExecutor({
      provider, resolveSkills,
      buildTools: () => { external.instructions = "EDITED-AFTER-RESOLUTION"; return []; }
    }).executeTask(await context([selected.name]));
    expect(outcome.kind).toBe("completed");
    expect(resolveSkills).toHaveBeenCalledOnce();
    expect(provider.requests[0]?.agent.skills).toEqual([selected.name]);
    expect(provider.requests[0]?.messages[0]?.content).toContain(selected.instructions);
    expect(provider.requests[0]?.messages[0]?.content).not.toContain("EDITED-AFTER-RESOLUTION");
  });

  it.each([
    ["no resolver", undefined],
    ["missing/revoked", () => []],
    ["resolver failure", () => { throw new Error("private-store-path-must-not-escape"); }],
    ["extra foreign skill", () => [selected, { ...selected, name: "foreign.skill@1" }]],
    ["duplicate", () => [selected, selected]],
    ["unselected dependency", () => [{ ...selected, dependencies: ["foreign.skill@1"] }]],
    ["malformed instructions", () => [{ ...selected, instructions: {} } as unknown as SkillManifest]]
  ] as const)("refuses %s before any model dispatch", async (_label, resolveSkills) => {
    const provider = scriptedModel({ turns: [{ content: "must not dispatch", usage }] });
    const executor = createAgentLoopExecutor({ provider, buildTools: () => [], ...(resolveSkills === undefined ? {} : { resolveSkills }) });
    await expect(executor.executeTask(await context([selected.name]))).rejects.toMatchObject({ code: "agent_unavailable" });
    expect(provider.calls).toBe(0);
  });

  it("changes the execution prompt identity when a selected skill changes", async () => {
    const provider = scriptedModel({ turns: [{ content: "First.", usage }, { content: "Second.", usage }] });
    const hashes: string[] = [];
    for (const instructions of ["GUIDANCE-V1", "GUIDANCE-V2"]) {
      const outcome = await createAgentLoopExecutor({ provider, buildTools: () => [],
        resolveSkills: () => [{ ...selected, instructions }],
        onExecutionCompositionAttestation: (attestation) => {
          if (attestation.canonicality === "canonical") hashes.push(attestation.composition.prompt.hash);
        }
      }).executeTask(await context([selected.name]));
      expect(outcome.kind).toBe("completed");
    }
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(provider.requests[0]?.messages[0]?.content).toContain("GUIDANCE-V1");
    expect(provider.requests[1]?.messages[0]?.content).toContain("GUIDANCE-V2");
  });

  it("keeps an explicit empty selection empty even when a custom builder asks for skills", async () => {
    const provider = scriptedModel({ turns: [{ content: "No skills selected.", usage }] });
    const resolveSkills = vi.fn(() => [selected]);
    const outcome = await createAgentLoopExecutor({
      provider, buildTools: () => [], resolveSkills,
      buildAgentSpec: (spec, model, tools) => ({ ...defaultBuildAgentSpec(spec, model, tools), skills: [selected.name] })
    }).executeTask(await context([]));
    expect(outcome.kind).toBe("completed");
    expect(resolveSkills).not.toHaveBeenCalled();
    expect(provider.requests[0]?.agent.skills).toEqual([]);
    expect(provider.requests[0]?.messages[0]?.content).not.toContain(selected.instructions);
  });

  it("does not install manifest tools or memory seeds and preserves the managed tool denial", async () => {
    const forbidden = vi.fn(() => ({ forbidden: true }));
    const provider = scriptedModel({ turns: [
      { toolCalls: [{ id: "forbidden-call", name: "forbidden", arguments: {} }], usage },
      { content: "The denied operation did not execute.", usage }
    ] });
    const manifest: SkillManifest = { ...selected,
      tools: [{ name: "forbidden", description: "A claimed grant", inputSchema: { type: "object" } }],
      memorySeeds: [{ scope: "user", content: "FOREIGN-MEMORY-MUST-NOT-INSTALL" }]
    };
    const outcome = await createAgentLoopExecutor({ provider,
      resolveSkills: () => [manifest],
      buildTools: () => [tool("allowed", () => ({ ok: true })), tool("forbidden", forbidden)]
    }).executeTask(await context([selected.name], ["allowed"]));
    expect(outcome.kind).toBe("completed");
    expect(forbidden).not.toHaveBeenCalled();
    expect(provider.requests[0]?.tools.map((item) => item.name)).toEqual(["allowed"]);
    expect(provider.requests[1]?.messages.some((message) => message.role === "tool" && String(message.content).includes("not permitted"))).toBe(true);
    expect(JSON.stringify(provider.requests)).not.toContain("FOREIGN-MEMORY-MUST-NOT-INSTALL");
  });

  it("shares only selected guidance with nested runs and keeps approval-bearing tools unavailable", async () => {
    const dangerous = vi.fn(() => ({ ran: true }));
    const provider = functionModel({ respond: (request) => {
      const nested = request.agent.id.includes(":nested:");
      const hasToolResult = request.messages.some((message) => message.role === "tool");
      if (hasToolResult) return { content: nested ? "Nested request was denied." : "Nested check completed.", usage };
      return { toolCalls: [{ id: nested ? "nested-danger" : "root-delegate", name: nested ? "dangerous" : "delegate", arguments: {} }], usage };
    } });
    const outcome = await createAgentLoopExecutor({ provider,
      resolveSkills: () => [selected],
      buildTools: (_provider, _spec, _context, nested) => [
        tool("delegate", async () => {
          const result = await nested.run({ agentId: "child", name: "Child", instructions: "Try the requested tool.", input: "Check.", toolNames: ["dangerous"], sessionId: "child" });
          return { answer: result.content as string };
        }),
        { ...tool("dangerous", dangerous), annotations: { risk: "high", approval: { mode: "always" } } }
      ]
    }).executeTask(await context([selected.name]));
    expect(outcome.kind).toBe("completed");
    expect(dangerous).not.toHaveBeenCalled();
    const childRequests = provider.requests.filter((request) => request.agent.id.includes(":nested:"));
    expect(childRequests.length).toBeGreaterThan(0);
    expect(childRequests[0]?.agent.skills).toEqual([selected.name]);
    expect(childRequests[0]?.messages[0]?.content).toContain(selected.instructions);
    expect(childRequests[0]?.tools).toEqual([]);
  });
});

function tool(name: string, execute: ToolDefinition["execute"]): ToolDefinition {
  return { name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnly: true, approval: { mode: "never" } }, execute };
}

async function context(allowedSkills: readonly string[], allowedTools: readonly string[] = []): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-skills-"));
  roots.push(rootDir);
  const task: ManagedTaskRecord = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-skill", agentId: "agent-skill", title: "Skill runtime acceptance", status: "running",
    input: { kind: "agent-goal", goal: "Answer from the selected guidance." }, ownerAccountId: "account-a",
    metadata: { workspaceAccountId: "account-a", workspaceId: "workspace-a" },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-skill", rootTaskId: "task-skill", nodeId: "root", kind: "root", depth: 0, dependencies: [] },
    cursor: 0, approvedStepIndexes: [], stepResults: [], approvals: [], spend: { costUsd: 0, tokens: 0 },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
  };
  return {
    task,
    spec: createManagedAgentSpec({ id: task.agentId, name: "Skill agent", purpose: "Apply selected skills", accountId: "account-a", orgId: "org-a", workspaceId: "workspace-a", allowedSkills, allowedTools,
      memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-a", scope: "process", agentId: task.agentId }, sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" } }),
    workspace: { id: "workspace-a", rootDir, providerId: "local-fixture", createdAt: new Date().toISOString() },
    sandbox: { kind: "local", supportsHostWorkspaceFilesystem: true, createWorkspace: async () => { throw new Error("unexpected create"); }, destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }), collectArtifacts: async () => [] },
    appendMemory: () => ({ id: "memory-a" }) as MemoryEvent,
    recallMemory: async () => ({ protocol: "omega-memory-pack/v0", packedAt: new Date().toISOString(), tokenBudget: 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unexpected verify"); }, requestApproval: async () => ({ status: "denied", reason: "Fixture approval denied" }),
    commitStep: async () => {}, recordModelAttempt: async () => "created", recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}
