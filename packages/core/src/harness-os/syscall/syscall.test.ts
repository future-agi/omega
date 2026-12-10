import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  authorizeOmegaOperation,
  FileOmegaAuditLogStore,
  InMemoryOmegaAuditLogStore,
  verifyOmegaAuditLogChain,
  type OmegaAccessPolicy,
  type OmegaAuditLogEntry,
  type OmegaPrincipal,
  type ToolDefinition,
  type ToolPermissionGrant,
  type ToolPermissionRequirement,
  type ToolPermissionSurface,
  type ToolResult
} from "../../index.js";
import {
  authorizeSyscallOrThrow,
  capabilitiesFromAllowedTools,
  capabilitySet,
  createSyscallTable,
  createSyscallSandboxBroker,
  fullTrustCapabilitySet,
  isSyscallDenied,
  SyscallDenied,
  syscallForToolCall,
  type CapabilitySet,
  type Syscall
} from "./index.js";

// A base policy mirroring the operator gate (authz.ts buildOsAccessPolicy): operator holds `*` on `*`,
// everything else default-deny. The agent's per-agent capability set is merged ON TOP per decision.
const BASE_POLICY: OmegaAccessPolicy = {
  roles: [{ role: "operator", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny"
};

const FIXED_NOW = "2026-07-07T00:00:00.000Z";
const AGENT: OmegaPrincipal = { id: "agent:worker-1", roles: [] };
const OPERATOR: OmegaPrincipal = { id: "os-operator", roles: ["operator"] };

function req(
  surface: ToolPermissionSurface,
  grants: readonly ToolPermissionGrant[],
  id = `${surface}:${grants.join("+")}`
): ToolPermissionRequirement {
  return {
    id,
    label: `${grants.join("/")} on ${surface}`,
    surface,
    grants,
    scope: "sandbox",
    reason: "test",
    risk: "high",
    duration: "per-call"
  };
}

function tool(
  name: string,
  permissions: readonly ToolPermissionRequirement[],
  execute: ToolDefinition["execute"] = () => ({ ok: true })
): ToolDefinition {
  return { name, description: name, inputSchema: { type: "object" }, annotations: { permissions }, execute };
}

function syscall(principal: OmegaPrincipal, requirements: readonly ToolPermissionRequirement[], toolName = "t"): Syscall {
  return { principal, op: { toolName, callId: `${toolName}-call` }, requirements };
}

/** Build a table over a fresh in-memory ledger with a fixed capability set + clock. */
function tableFor(capabilities: CapabilitySet) {
  const auditLog = new InMemoryOmegaAuditLogStore();
  const table = createSyscallTable({ policy: BASE_POLICY, auditLog, grantsFor: () => capabilities, nowIso: () => FIXED_NOW });
  return { table, auditLog };
}

/** The full ledger in append order (index 0 oldest), the order verifyOmegaAuditLogChain requires. */
async function appendOrdered(auditLog: InMemoryOmegaAuditLogStore): Promise<OmegaAuditLogEntry[]> {
  const entries = await auditLog.list();
  return entries.slice().sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
}

describe("syscall table — default-deny capability authorization", () => {
  it("DEFAULT-DENY: an agent with an empty capability set is denied a privileged tool", async () => {
    const { table } = tableFor(capabilitySet([]));
    const decision = await table.authorize(syscall(AGENT, [req("network", ["network"])]));
    expect(decision.decision).toBe("deny");
    expect(decision.unmet?.grant).toBe("network");
    expect(decision.unmet?.requirement.surface).toBe("network");
  });

  it("a GRANTED capability allows the syscall", async () => {
    const { table } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read"] }]));
    const decision = await table.authorize(syscall(AGENT, [req("filesystem", ["read"])]));
    expect(decision.decision).toBe("allow");
    expect(decision.capabilityGrantsUsed).toEqual([
      { surface: "filesystem", grant: "read", requirementId: "filesystem:read", matchedRole: "omega-syscall-capability" }
    ]);
  });

  it("an UNGRANTED network:egress denies (agent granted only filesystem:read)", async () => {
    const { table } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read"] }]));
    const decision = await table.authorize(syscall(AGENT, [req("network", ["network"], "net-egress")]));
    expect(decision.decision).toBe("deny");
    expect(decision.unmet?.requirement.id).toBe("net-egress");
  });

  it("a MULTI-GRANT requirement is denied when only PARTIALLY covered (needs read AND write)", async () => {
    const { table, auditLog } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read"] }]));
    const decision = await table.authorize(syscall(AGENT, [req("filesystem", ["read", "write"])]));
    expect(decision.decision).toBe("deny");
    expect(decision.unmet?.grant).toBe("write");
    // The covered grant (read) is still recorded as an allow; the missing one (write) as a deny.
    const entries = await appendOrdered(auditLog);
    expect(entries.map((e) => e.authorization.decision)).toEqual(["allow", "deny"]);
  });

  it("the operator / full-trust path holds `*` — every capability allowed", async () => {
    const { table } = tableFor(fullTrustCapabilitySet());
    const decision = await table.authorize(syscall(AGENT, [req("network", ["network"]), req("terminal", ["execute"])]));
    expect(decision.decision).toBe("allow");
    expect(decision.capabilityGrantsUsed).toHaveLength(2);
  });

  it("a principal holding an operator ROLE is allowed via the BASE policy (role, not capability set)", async () => {
    // grantsFor returns an EMPTY capability set, yet the operator role's `*` in the base policy admits it.
    const { table } = tableFor(capabilitySet([]));
    const decision = await table.authorize(syscall(OPERATOR, [req("terminal", ["execute"])]));
    expect(decision.decision).toBe("allow");
    expect(decision.capabilityGrantsUsed[0]?.matchedRole).toBe("operator");
  });

  it("a NON-PRIVILEGED tool (no declared permissions) is allowed and NOT recorded", async () => {
    const { table, auditLog } = tableFor(capabilitySet([]));
    const decision = await table.authorize(syscall(AGENT, []));
    expect(decision.decision).toBe("allow");
    expect(decision.auditEntryIds).toHaveLength(0);
    expect(await auditLog.list()).toHaveLength(0); // ledger stays a privileged-op feed
  });
});

describe("syscall table — audit convergence + chain integrity", () => {
  it("records EVERY decision (allow AND deny) to the audit store", async () => {
    const { table, auditLog } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read"] }]));
    await table.authorize(syscall(AGENT, [req("filesystem", ["read"])], "read_file")); // allow
    await table.authorize(syscall(AGENT, [req("network", ["network"])], "http_get")); // deny
    const entries = await appendOrdered(auditLog);
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.authorization.decision)).toEqual(["allow", "deny"]);
    // The audit record carries the op identity (never a secret) for the per-agent "prove" feed.
    expect(entries[0]?.authorization.metadata).toMatchObject({ source: "omega-os-syscall", toolName: "read_file" });
  });

  it("the recorded chain VERIFIES and TAMPER is caught", async () => {
    const { table, auditLog } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read", "write"] }]));
    await table.authorize(syscall(AGENT, [req("filesystem", ["read"])]));
    await table.authorize(syscall(AGENT, [req("filesystem", ["write"])]));
    const entries = await appendOrdered(auditLog);
    expect(verifyOmegaAuditLogChain(entries).ok).toBe(true);

    // Tamper: flip a recorded decision without recomputing its hash → chain break at that index.
    const tampered = entries.map((e, i) =>
      i === 0 ? { ...e, authorization: { ...e.authorization, decision: "deny" as const } } : e
    );
    const verification = verifyOmegaAuditLogChain(tampered);
    expect(verification.ok).toBe(false);
    if (!verification.ok) {
      expect(verification.firstBreak.index).toBe(0);
      expect(verification.firstBreak.reason).toBe("hash_mismatch");
    }
  });

  it("operator verbs AND agent syscalls converge into ONE verifiable chain (same store)", async () => {
    const auditLog = new InMemoryOmegaAuditLogStore();
    // An operator control verb recorded exactly as authz.ts does — same store, same authorization shape.
    const operatorVerb = authorizeOmegaOperation(OPERATOR, { action: "kill", resource: "process", resourceId: "p1" }, BASE_POLICY, {
      at: FIXED_NOW
    });
    await auditLog.record(operatorVerb, { recordedAt: FIXED_NOW });
    // An agent syscall through the table, sharing the SAME ledger.
    const table = createSyscallTable({
      policy: BASE_POLICY,
      auditLog,
      grantsFor: () => capabilitySet([{ surface: "terminal", grants: ["execute"] }]),
      nowIso: () => FIXED_NOW
    });
    await table.authorize(syscall(AGENT, [req("terminal", ["execute"])], "bash"));
    const entries = await appendOrdered(auditLog);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.authorization.action).toBe("kill"); // operator verb
    expect(entries[1]?.authorization.action).toBe("execute"); // agent syscall
    expect(verifyOmegaAuditLogChain(entries).ok).toBe(true);
  });

  it("on-disk tamper is detected across a reload (FileOmegaAuditLogStore)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-syscall-"));
    const file = path.join(dir, "syscall-audit.json");
    const auditLog = new FileOmegaAuditLogStore(file);
    const table = createSyscallTable({
      policy: BASE_POLICY,
      auditLog,
      grantsFor: () => capabilitySet([{ surface: "filesystem", grants: ["read"] }]),
      nowIso: () => FIXED_NOW
    });
    await table.authorize(syscall(AGENT, [req("filesystem", ["read"])]));

    // Corrupt the persisted authorization content on disk.
    const raw = JSON.parse(await readFile(file, "utf8")) as { entries: OmegaAuditLogEntry[] };
    raw.entries[0]!.authorization = { ...raw.entries[0]!.authorization, decision: "deny" };
    await writeFile(file, JSON.stringify(raw), "utf8");

    const reloaded = new FileOmegaAuditLogStore(file);
    const entries = (await reloaded.list()).slice().sort((a, b) => (a.entryId < b.entryId ? -1 : 1));
    expect(verifyOmegaAuditLogChain(entries).ok).toBe(false);
  });
});

describe("syscall table — enforcement guard + tool-call glue", () => {
  it("authorizeSyscallOrThrow returns the receipt on allow and THROWS SyscallDenied on deny", async () => {
    const { table } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read"] }]));
    const allowed = await authorizeSyscallOrThrow(table, syscall(AGENT, [req("filesystem", ["read"])]));
    expect(allowed.decision).toBe("allow");

    await expect(authorizeSyscallOrThrow(table, syscall(AGENT, [req("network", ["network"])]))).rejects.toBeInstanceOf(
      SyscallDenied
    );
  });

  it("syscallForToolCall resolves a tool's annotations.permissions into a Syscall", () => {
    const t = tool("http_get", [req("network", ["network"])]);
    const built = syscallForToolCall({
      principal: AGENT,
      toolName: t.name,
      callId: "c1",
      taskId: "task-1",
      agentId: "agent:worker-1",
      annotations: t.annotations
    });
    expect(built.op).toEqual({ toolName: "http_get", callId: "c1", taskId: "task-1", agentId: "agent:worker-1" });
    expect(built.requirements).toEqual(t.annotations?.permissions);
  });

  it("capabilitiesFromAllowedTools unions the permissions its allowed tools declare", () => {
    const set = capabilitiesFromAllowedTools([
      tool("read_file", [req("filesystem", ["read"])]),
      tool("write_file", [req("filesystem", ["write"])]),
      tool("http_get", [req("network", ["network"])])
    ]);
    const fs = set.capabilities.find((c) => c.surface === "filesystem");
    expect(fs?.grants.slice().sort()).toEqual(["read", "write"]);
    expect(set.capabilities.find((c) => c.surface === "network")?.grants).toEqual(["network"]);
  });
});

// The "drive it through a real tool call" proof: run the EXACT resolution the runtime tool loop will run
// (resolve annotations.permissions → syscallForToolCall → authorizeSyscallOrThrow → catch SyscallDenied →
// the tool NEVER executes), with an agent granted only filesystem:read calling a network tool.
describe("syscall table — runtime-seam simulation (default-deny at the tool loop)", () => {
  it("a network tool call is DENIED before execute + audited when the agent holds only filesystem:read", async () => {
    let executed = false;
    const networkTool = tool("http_get", [req("network", ["network"], "net-egress")], () => {
      executed = true;
      return { ok: true };
    });
    const auditLog = new InMemoryOmegaAuditLogStore();
    const table = createSyscallTable({
      policy: BASE_POLICY,
      auditLog,
      grantsFor: () => capabilitySet([{ surface: "filesystem", grants: ["read"] }]),
      nowIso: () => FIXED_NOW
    });

    // ── the runtime seam, verbatim ──
    let toolResult: ToolResult | undefined;
    try {
      await authorizeSyscallOrThrow(
        table,
        syscallForToolCall({
          principal: AGENT,
          toolName: networkTool.name,
          callId: "http-1",
          agentId: "agent:worker-1",
          annotations: networkTool.annotations
        })
      );
      // (would run) await networkTool.execute({}, ctx)
      executed = true;
    } catch (error) {
      if (isSyscallDenied(error)) {
        toolResult = {
          id: "http-1",
          name: networkTool.name,
          ok: false,
          content: { error: "syscall denied", reason: error.message },
          error: error.message,
          metadata: { syscallDenied: true, unmetGrant: error.unmetGrant ?? null }
        };
      } else {
        throw error;
      }
    }

    expect(executed).toBe(false); // the tool NEVER ran
    expect(toolResult?.ok).toBe(false);
    expect(toolResult?.metadata).toMatchObject({ syscallDenied: true, unmetGrant: "network" });
    // And the denial is on the tamper-evident ledger.
    const entries = await appendOrdered(auditLog);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.authorization.decision).toBe("deny");
    expect(verifyOmegaAuditLogChain(entries).ok).toBe(true);
  });
});

describe("recordUnprivileged — complete audit trail (every tool invocation receipted)", () => {
  const EMPTY_CAPS = { capabilities: [] } as CapabilitySet;

  it("DEFAULT: a no-requirement tool call is allowed but NOT recorded (lean ledger)", async () => {
    const auditLog = new InMemoryOmegaAuditLogStore();
    const table = createSyscallTable({ policy: BASE_POLICY, auditLog, grantsFor: () => EMPTY_CAPS, nowIso: () => FIXED_NOW });
    const decision = await table.authorize(syscall(AGENT, [], "compute"));
    expect(decision.decision).toBe("allow");
    expect(decision.auditEntryIds).toEqual([]);
    expect(await auditLog.list()).toHaveLength(0); // undeclared tool leaves NO receipt (the gap)
  });

  it("recordUnprivileged: the SAME call is allowed AND recorded — a complete audit trail", async () => {
    const auditLog = new InMemoryOmegaAuditLogStore();
    const table = createSyscallTable({ policy: BASE_POLICY, auditLog, grantsFor: () => EMPTY_CAPS, nowIso: () => FIXED_NOW, recordUnprivileged: true });
    const decision = await table.authorize(syscall(AGENT, [], "compute"));
    expect(decision.decision).toBe("allow"); // still allowed (non-privileged by declaration)
    expect(decision.auditEntryIds).toHaveLength(1); // ...but now RECEIPTED
    const entries = await auditLog.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.authorization.decision).toBe("allow");
    expect(entries[0]!.authorization.resourceId).toBe("compute"); // the tool name is in the receipt
  });
})

describe("createSyscallSandboxBroker — REAL interposition (the EFFECT is gated, not the tool's declaration)", () => {
  it("DENIES an actual exec + records the deny when process:execute is not granted", async () => {
    const { table, auditLog } = tableFor(capabilitySet([{ surface: "filesystem", grants: ["read"] }])); // NO process:execute
    const broker = createSyscallSandboxBroker(table, AGENT);
    await expect(broker({ kind: "exec", detail: "rm -rf /" })).rejects.toThrow(); // the effect itself is blocked
    expect((await auditLog.list()).some((e) => e.authorization.decision === "deny")).toBe(true); // + receipted
  });

  it("ALLOWS + records an actual exec when process:execute IS granted", async () => {
    const { table, auditLog } = tableFor(capabilitySet([{ surface: "terminal", grants: ["execute"] }]));
    const broker = createSyscallSandboxBroker(table, AGENT);
    await broker({ kind: "exec", detail: "ls -la" }); // resolves = allowed
    expect((await auditLog.list()).some((e) => e.authorization.decision === "allow")).toBe(true);
  });

  it("gates fs-write independently of exec — least privilege on the ACTUAL effect", async () => {
    const { table } = tableFor(capabilitySet([{ surface: "terminal", grants: ["execute"] }])); // exec but NOT fs-write
    const broker = createSyscallSandboxBroker(table, AGENT);
    await broker({ kind: "exec", detail: "ok" }); // exec allowed
    await expect(broker({ kind: "fs-write", detail: "/etc/passwd" })).rejects.toThrow(); // write DENIED
  });
})
