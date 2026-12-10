import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  PermissionController,
  type AgentSpec,
  type RuntimeContext,
  type ToolApprovalRequest,
  type ToolPermissionRequirement
} from "./index.js";

/** Edge, error, durability and isolation paths of the permission controller that permissions.test.ts leaves out. */

const agent: AgentSpec = { id: "agent-a", name: "A", instructions: "x", model: "m", tools: [] };
const permission: ToolPermissionRequirement = {
  id: "notification.send",
  label: "Send notification",
  surface: "notification",
  grants: ["send"],
  scope: "os-user",
  reason: "Notify.",
  risk: "medium",
  duration: "until-revoked"
};
const ctx = (over: Partial<RuntimeContext> = {}): RuntimeContext => ({
  runId: "run_1",
  traceId: "t",
  agent,
  sessionId: "s1",
  userId: "u1",
  workspaceId: "w1",
  ...over
});
const call = (args: Record<string, string> = { body: "hi" }, callId = "c1"): ToolApprovalRequest => ({
  id: `approval_${callId}`,
  toolName: "notify",
  callId,
  arguments: args,
  reason: "needs permission",
  risk: "medium",
  annotations: { title: "Notify", risk: "medium", permissions: [permission], approval: { mode: "always" } }
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-perm-"));
  dirs.push(dir);
  return dir;
}

describe("permission controller: grant lifecycle and isolation", () => {
  it("an approval with an expiry in the past never covers a call; the same call queues again", async () => {
    const c = new PermissionController(new InMemoryPermissionStore());
    const first = await c.resolveToolApproval(call(), ctx());
    expect(first.approved).toBe(false);
    await c.approve(first.metadata!.permissionRequestId as string, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const again = await c.resolveToolApproval(call(), ctx());
    expect(again.approved).toBe(false);
  });

  it("a grant with a future expiry covers the call", async () => {
    const c = new PermissionController(new InMemoryPermissionStore());
    const first = await c.resolveToolApproval(call(), ctx());
    await c.approve(first.metadata!.permissionRequestId as string, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect((await c.resolveToolApproval(call(), ctx())).approved).toBe(true);
  });

  it("revoking a grant stops it covering calls at once and records why", async () => {
    const store = new InMemoryPermissionStore();
    const c = new PermissionController(store);
    const first = await c.resolveToolApproval(call(), ctx());
    const { grants } = await c.approve(first.metadata!.permissionRequestId as string, { reviewerId: "rev" });
    expect((await c.resolveToolApproval(call(), ctx())).approved).toBe(true);
    const revoked = await c.revokeGrant(grants[0]!.id, "policy change");
    expect(revoked).toMatchObject({ status: "revoked", metadata: { revokeReason: "policy change" } });
    expect((await c.resolveToolApproval(call(), ctx())).approved).toBe(false);
  });

  it("a rejection creates no grant, and a request cannot be decided twice or unknown", async () => {
    const store = new InMemoryPermissionStore();
    const c = new PermissionController(store);
    const first = await c.resolveToolApproval(call(), ctx());
    const id = first.metadata!.permissionRequestId as string;
    const rejected = await c.reject(id, { reason: "no" });
    expect(rejected.grants).toEqual([]);
    expect(rejected.request.status).toBe("rejected");
    await expect(c.approve(id)).rejects.toThrow(/already resolved/);
    await expect(c.reject(id)).rejects.toThrow(/already resolved/);
    await expect(c.approve("nope")).rejects.toThrow();
    expect(await store.listGrants()).toEqual([]);
  });

  it("a grant is bound to its agent, user, workspace and tool", async () => {
    const c = new PermissionController(new InMemoryPermissionStore());
    const first = await c.resolveToolApproval(call(), ctx());
    await c.approve(first.metadata!.permissionRequestId as string);
    expect((await c.resolveToolApproval(call(), ctx())).approved).toBe(true);
    const other: Array<[string, RuntimeContext]> = [
      ["agent", ctx({ agent: { ...agent, id: "agent-b" } })],
      ["user", ctx({ userId: "u2" })],
      ["workspace", ctx({ workspaceId: "w2" })]
    ];
    for (const [label, context] of other) {
      expect((await c.resolveToolApproval(call(), context)).approved, label).toBe(false);
    }
    expect((await c.resolveToolApproval({ ...call(), toolName: "notify_other" }, ctx())).approved).toBe(false);
  });

  it("a store whose listGrants ignores its filter still cannot leak a grant across user or workspace", async () => {
    const inner = new InMemoryPermissionStore();
    const lax = Object.create(inner) as InMemoryPermissionStore;
    lax.listGrants = () => inner.listGrants(); // third-party store: no filtering at all
    const c = new PermissionController(lax);
    const first = await c.resolveToolApproval(call(), ctx());
    await c.approve(first.metadata!.permissionRequestId as string);
    expect((await c.resolveToolApproval(call(), ctx())).approved).toBe(true);
    expect((await c.resolveToolApproval(call(), ctx({ userId: "u2" }))).approved).toBe(false);
    expect((await c.resolveToolApproval(call(), ctx({ workspaceId: "w2" }))).approved).toBe(false);
  });

  it("exact scope covers only the approved arguments; any scope covers every argument", async () => {
    const c = new PermissionController(new InMemoryPermissionStore());
    const a = await c.resolveToolApproval(call({ body: "one" }), ctx());
    await c.approve(a.metadata!.permissionRequestId as string); // exact is the default
    expect((await c.resolveToolApproval(call({ body: "one" }), ctx())).approved).toBe(true);
    const b = await c.resolveToolApproval(call({ body: "two" }), ctx());
    expect(b.approved).toBe(false);
    await c.approve(b.metadata!.permissionRequestId as string, { argumentScope: "any" });
    for (const body of ["three", "four", ""]) {
      expect((await c.resolveToolApproval(call({ body }), ctx())).approved, body).toBe(true);
    }
  });

  it("refuses malformed decisions before recording anything", async () => {
    const store = new InMemoryPermissionStore();
    const c = new PermissionController(store);
    const first = await c.resolveToolApproval(call(), ctx());
    const id = first.metadata!.permissionRequestId as string;
    await expect(c.approve(id, { argumentScope: "wide" as never })).rejects.toThrow(/argumentScope/);
    await expect(c.approve(id, { arguments: { body: "x" }, argumentScope: "any" })).rejects.toThrow(/cannot cover any/);
    await expect(c.approve(id, { arguments: [] as never })).rejects.toThrow(/JSON object/);
    await expect(c.reject(id, { arguments: { body: "x" } })).rejects.toThrow(/only to an approval/);
    expect((await store.getRequest(id))!.status).toBe("pending");
    expect(await store.listGrants()).toEqual([]);
  });

  it("approving with edits grants the reviewer's arguments for the original call and the edited one", async () => {
    const c = new PermissionController(new InMemoryPermissionStore());
    const first = await c.resolveToolApproval(call({ body: "draft" }), ctx());
    await c.approve(first.metadata!.permissionRequestId as string, { arguments: { body: "final" } });
    const original = await c.resolveToolApproval(call({ body: "draft" }), ctx());
    expect(original).toMatchObject({ approved: true, arguments: { body: "final" } });
    expect((await c.resolveToolApproval(call({ body: "final" }), ctx())).approved).toBe(true);
    expect((await c.resolveToolApproval(call({ body: "other" }), ctx())).approved).toBe(false);
  });

  it("per-call grants do not leak to another call id or run", async () => {
    const c = new PermissionController(new InMemoryPermissionStore());
    const perCall = (callId: string): ToolApprovalRequest => {
      const base = call({ body: "hi" }, callId);
      return { ...base, annotations: { ...base.annotations!, permissions: [{ ...permission, id: "pc", duration: "per-call" }] } };
    };
    const first = await c.resolveToolApproval(perCall("c1"), ctx());
    await c.approve(first.metadata!.permissionRequestId as string);
    expect((await c.resolveToolApproval(perCall("c1"), ctx())).approved).toBe(true);
    expect((await c.resolveToolApproval(perCall("c2"), ctx())).approved).toBe(false);
    expect((await c.resolveToolApproval(perCall("c1"), ctx({ runId: "run_2" }))).approved).toBe(false);
  });
});

describe("permission controller: durability and concurrency", () => {
  it("survives a restart: a pending request is decided by a new process and a third one sees the grant", async () => {
    const file = path.join(await tmp(), "perm.json");
    const before = new PermissionController(new FilePermissionStore(file));
    const queued = await before.resolveToolApproval(call(), ctx());
    expect(queued.approved).toBe(false);
    const id = queued.metadata!.permissionRequestId as string;

    const reviewer = new PermissionController(new FilePermissionStore(file)); // "restart"
    expect((await reviewer.store.getRequest(id))?.status).toBe("pending");
    await reviewer.approve(id, { reviewerId: "alice" });

    const later = new PermissionController(new FilePermissionStore(file));
    const decision = await later.resolveToolApproval(call(), ctx());
    expect(decision).toMatchObject({ approved: true, reviewerId: "alice" });
    // a revoke by yet another process is seen too
    const grant = (await later.store.listGrants({ status: "active" }))[0]!;
    await new PermissionController(new FilePermissionStore(file)).revokeGrant(grant.id);
    expect((await later.resolveToolApproval(call(), ctx())).approved).toBe(false);
  });

  it("40 simultaneous identical calls over two store instances on one file queue exactly one request", async () => {
    const file = path.join(await tmp(), "perm.json");
    const controllers = [new PermissionController(new FilePermissionStore(file)), new PermissionController(new FilePermissionStore(file))];
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => controllers[i % 2]!.resolveToolApproval(call({ body: "same" }, `c${i}`), ctx({ runId: `run_${i}` })))
    );
    const ids = new Set(results.map((r) => r.metadata!.permissionRequestId));
    expect(ids.size).toBe(1);
    const stored = await controllers[0]!.store.listRequests();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.callers).toHaveLength(39); // the request carries the first call; the other 39 distinct run/call ids fold in as callers
  });

  it("a corrupt permission file is an error, never an empty store that silently drops grants", async () => {
    const file = path.join(await tmp(), "perm.json");
    await writeFile(file, "{not json", "utf8");
    const c = new PermissionController(new FilePermissionStore(file));
    await expect(c.resolveToolApproval(call(), ctx())).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{not json"); // untouched
  });

  it("requests older than the TTL expire and cannot be approved; fresh ones can", async () => {
    const store = new InMemoryPermissionStore();
    const c = new PermissionController(store, { requestTtlMs: 1000 });
    const old = await c.resolveToolApproval(call({ body: "old" }), ctx());
    const expired = await c.expireStaleRequests(Date.now() + 5000);
    expect(expired.map((r) => r.id)).toContain(old.metadata!.permissionRequestId);
    await expect(c.approve(old.metadata!.permissionRequestId as string)).rejects.toThrow();
    const fresh = await c.resolveToolApproval(call({ body: "new" }), ctx());
    await expect(c.approve(fresh.metadata!.permissionRequestId as string)).resolves.toBeDefined();
  });
});
