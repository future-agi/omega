import { describe, expect, it } from "vitest";
import {
  assertToolPermissionGrant, createPermissionGuardedTools, createToolPermissionApprovalRequest, InMemoryPermissionStore,
  PermissionController, requiresToolPermissionGrant, ToolPermissionRequiredError, type AgentSpec, type RuntimeContext, type ToolDefinition
} from "./index.js";

/** Direct tests of the tool-side permission guard exports: the guard holds inside the tool, whatever the runtime approves. */
const agent: AgentSpec = { id: "a", name: "A", instructions: "x", model: "m", tools: [] };
const ctx = (over: Partial<RuntimeContext> = {}): RuntimeContext => ({ runId: "r1", traceId: "t", agent, sessionId: "s", userId: "u1", workspaceId: "w1", ...over });
const permission = { id: "files.delete", label: "Delete files", surface: "filesystem", grants: ["write"], scope: "workspace", reason: "Deletes.", risk: "high", duration: "until-revoked" } as never;
function makeTool(ran: string[], annotations: Record<string, unknown> | null = { title: "Delete", risk: "high", permissions: [permission] }): ToolDefinition {
  return { name: "delete_file", description: "d", inputSchema: { path: "string" }, ...(annotations === null ? {} : { annotations }), execute: async (input: { path: string }) => { ran.push(input.path); return { deleted: input.path }; } } as never;
}

describe("tool permission guard", () => {
  it("requiresToolPermissionGrant: true for a tool with permissions, false for one without or with none declared", () => {
    expect(requiresToolPermissionGrant(makeTool([]))).toBe(true);
    expect(requiresToolPermissionGrant(makeTool([], null))).toBe(false);
    expect(requiresToolPermissionGrant(makeTool([], { title: "Read", risk: "low" }))).toBe(false);
  });

  it("createToolPermissionApprovalRequest names the tool, carries the arguments and a stable call id per call", () => {
    const t = makeTool([]);
    const a = createToolPermissionApprovalRequest(t, { path: "a.txt" }, ctx());
    const again = createToolPermissionApprovalRequest(t, { path: "a.txt" }, ctx());
    const other = createToolPermissionApprovalRequest(t, { path: "b.txt" }, ctx());
    expect(a.toolName).toBe("delete_file");
    expect(a.arguments).toEqual({ path: "a.txt" });
    expect(a.callId).toBe(again.callId);
    expect(a.callId).not.toBe(other.callId);
    expect(createToolPermissionApprovalRequest(t, { path: "a.txt" }, ctx(), { reason: "because" }).reason).toBe("because");
  });

  it("assertToolPermissionGrant: no grant needed returns undefined; missing grant queues one request and throws; an approved grant is returned", async () => {
    const controller = new PermissionController(new InMemoryPermissionStore());
    expect(await assertToolPermissionGrant(controller, makeTool([], null), { path: "x" }, ctx())).toBeUndefined();

    const t = makeTool([]);
    const error = await assertToolPermissionGrant(controller, t, { path: "x" }, ctx()).catch((e) => e);
    expect(error).toBeInstanceOf(ToolPermissionRequiredError);
    await assertToolPermissionGrant(controller, t, { path: "x" }, ctx()).catch(() => undefined);
    const pending = await controller.store.listRequests({ status: "pending" });
    expect(pending).toHaveLength(1);

    await controller.approve(pending[0]!.id, { reviewerId: "r" });
    const grant = await assertToolPermissionGrant(controller, t, { path: "x" }, ctx());
    expect(grant?.toolName).toBe("delete_file");
    // a different argument is not covered by an exact grant
    await expect(assertToolPermissionGrant(controller, t, { path: "y" }, ctx())).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    // nor is another user
    await expect(assertToolPermissionGrant(controller, t, { path: "x" }, ctx({ userId: "u2" }))).rejects.toBeInstanceOf(ToolPermissionRequiredError);
  });

  it("createPermissionGuardedTools wraps every tool: the body does not run without a grant, runs with one, and unguarded tools pass through", async () => {
    const ran: string[] = [];
    const controller = new PermissionController(new InMemoryPermissionStore());
    const free = { ...makeTool(ran, null), name: "free_tool" } as ToolDefinition;
    const [guarded, passthrough] = createPermissionGuardedTools([makeTool(ran), free], controller);
    await expect((guarded!.execute as never as (i: unknown, c: unknown) => Promise<unknown>)({ path: "z" }, ctx())).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(ran).toEqual([]);
    await (passthrough!.execute as never as (i: unknown, c: unknown) => Promise<unknown>)({ path: "free" }, ctx());
    expect(ran).toEqual(["free"]);
    const [req] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(req!.id, { reviewerId: "r" });
    expect(await (guarded!.execute as never as (i: unknown, c: unknown) => Promise<unknown>)({ path: "z" }, ctx())).toEqual({ deleted: "z" });
    expect(ran).toEqual(["free", "z"]);
  });
});
