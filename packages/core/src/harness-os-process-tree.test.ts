import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentProcessError,
  AgentProcessNotFoundError,
  createAgentProcessKernel,
  restoreAgentProcessKernel,
  type AgentProcessKernel,
  type AgentProcessKernelSnapshot,
  type AgentProcessRecord
} from "./harness-os-process-kernel.js";
import {
  DEFAULT_AGENT_PROCESS_MAX_RETRIES,
  findOrphanAgentProcesses,
  getAgentProcessTree,
  killAgentProcessTree,
  listAgentProcessChildren,
  listAgentProcessDescendants,
  listAgentProcessRoots,
  requestStopAgentProcessTree,
  retryAgentProcessFrom,
  type AgentProcessTreeNode
} from "./harness-os/process/tree.js";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof AgentProcessError ? error.code : `not-AgentProcessError:${String(error)}`;
  }
}

function spawnRunning(kernel: AgentProcessKernel, id: string, parentProcessId?: string): AgentProcessRecord {
  kernel.spawn({ id, identity: { role: "worker" }, ...(parentProcessId !== undefined ? { parentProcessId } : {}) });
  return kernel.start(id);
}

/** root -> (c1, c2), c1 -> g1; all running. */
function spawnFamily(kernel: AgentProcessKernel): void {
  spawnRunning(kernel, "root");
  spawnRunning(kernel, "c1", "root");
  spawnRunning(kernel, "c2", "root");
  spawnRunning(kernel, "g1", "c1");
}

function ids(records: readonly AgentProcessRecord[]): string[] {
  return records.map((record) => record.ref.id);
}

function treeIds(node: AgentProcessTreeNode): unknown {
  return { id: node.record.ref.id, children: node.children.map(treeIds) };
}

describe("process tree - reads (3C.3)", () => {
  it("children / descendants / tree / roots over a live family", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    spawnRunning(kernel, "loner");

    expect(ids(listAgentProcessChildren(kernel, "root"))).toEqual(["c1", "c2"]);
    expect(ids(listAgentProcessChildren(kernel, "g1"))).toEqual([]);
    expect(ids(listAgentProcessDescendants(kernel, "root"))).toEqual(["c1", "c2", "g1"]);
    expect(treeIds(getAgentProcessTree(kernel, "root"))).toEqual({
      id: "root",
      children: [
        { id: "c1", children: [{ id: "g1", children: [] }] },
        { id: "c2", children: [] }
      ]
    });
    // Live parents anchor their subtrees: only parentless processes are roots here.
    expect(ids(listAgentProcessRoots(kernel))).toEqual(["root", "loner"]);
  });

  it("a dead or unknown parent makes the child a root; unknown ids fail closed", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    kernel.spawn({ id: "ghost-child", identity: { role: "worker" }, parentProcessId: "no-such-parent" });
    kernel.kill("c1", { reason: "test" });

    // g1's parent c1 is terminal -> g1 has no live parent -> root. c1 stays under live root.
    expect(ids(listAgentProcessRoots(kernel))).toEqual(["root", "g1", "ghost-child"]);
    expect(() => listAgentProcessChildren(kernel, "missing")).toThrowError(AgentProcessNotFoundError);
    expect(() => listAgentProcessDescendants(kernel, "missing")).toThrowError(AgentProcessNotFoundError);
    expect(() => getAgentProcessTree(kernel, "missing")).toThrowError(AgentProcessNotFoundError);
  });

  it("detects parentProcessId cycles (a<->b and self-cycle) instead of looping", () => {
    const kernel = createAgentProcessKernel();
    // spawn does not validate linkage, so a cycle is representable: a -> b -> a, and self -> self.
    kernel.spawn({ id: "a", identity: { role: "w" }, parentProcessId: "b" });
    kernel.spawn({ id: "b", identity: { role: "w" }, parentProcessId: "a" });
    kernel.spawn({ id: "self", identity: { role: "w" }, parentProcessId: "self" });
    spawnFamily(kernel); // an unrelated clean subtree

    expect(codeOf(() => listAgentProcessDescendants(kernel, "a"))).toBe("process_tree_cycle");
    expect(codeOf(() => getAgentProcessTree(kernel, "b"))).toBe("process_tree_cycle");
    expect(codeOf(() => listAgentProcessDescendants(kernel, "self"))).toBe("process_tree_cycle");
    expect(codeOf(() => killAgentProcessTree(kernel, "a"))).toBe("process_tree_cycle");
    // The cycle is reported, and nothing was applied to its members (fail-closed, no partial cascade).
    expect(kernel.getProcess("a")?.status).toBe("starting");
    // A cycle elsewhere does not poison an unrelated subtree.
    expect(ids(listAgentProcessDescendants(kernel, "root"))).toEqual(["c1", "c2", "g1"]);
  });
});

describe("process tree - cascade verbs (3C.3)", () => {
  it("killTree kills children before parents, through the lifecycle machine", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    const result = killAgentProcessTree(kernel, "root", { reason: "cascade teardown" });

    expect(result).toEqual([
      { id: "g1", outcome: "applied", status: "killed" },
      { id: "c1", outcome: "applied", status: "killed" },
      { id: "c2", outcome: "applied", status: "killed" },
      { id: "root", outcome: "applied", status: "killed" }
    ]);
    for (const id of ["root", "c1", "c2", "g1"]) {
      const record = kernel.getProcess(id);
      expect(record?.status).toBe("killed");
      expect(record?.endReason).toBe("cascade teardown");
      expect(record?.endReasonCategory).toBe("user");
      // The transition ran through the kernel: a typed `killed` event was appended.
      expect(record?.events.at(-1)?.type).toBe("killed");
    }
  });

  it("killTree is idempotent: already-terminal members are skipped and no events append", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    kernel.stop("c2", { reason: "already done" }); // pre-terminal member
    const first = killAgentProcessTree(kernel, "root");
    expect(first).toContainEqual({ id: "c2", outcome: "skipped", status: "stopped" });
    expect(first.filter((entry) => entry.outcome === "applied")).toHaveLength(3);

    const eventCounts = ["root", "c1", "c2", "g1"].map((id) => kernel.getEvents(id).length);
    const second = killAgentProcessTree(kernel, "root");
    expect(second.every((entry) => entry.outcome === "skipped")).toBe(true);
    expect(["root", "c1", "c2", "g1"].map((id) => kernel.getEvents(id).length)).toEqual(eventCounts);
    expect(kernel.getProcess("c2")?.status).toBe("stopped"); // a stop is never upgraded to a kill
  });

  it("requestStopTree drains running/paused members children-first and skips the rest", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    kernel.pause("c2");
    kernel.spawn({ id: "embryo", identity: { role: "worker" }, parentProcessId: "root" }); // still starting

    const result = requestStopAgentProcessTree(kernel, "root", { reason: "drain" });
    expect(result).toEqual([
      { id: "g1", outcome: "applied", status: "stopping" },
      { id: "c1", outcome: "applied", status: "stopping" },
      { id: "c2", outcome: "applied", status: "stopping" },
      { id: "embryo", outcome: "skipped", status: "starting" },
      { id: "root", outcome: "applied", status: "stopping" }
    ]);
    // Re-run: everything already stopping (or unstoppable) -> all skipped, idempotent.
    const rerun = requestStopAgentProcessTree(kernel, "root");
    expect(rerun.every((entry) => entry.outcome === "skipped")).toBe(true);
  });
});

describe("process tree - orphan detection (3C.6)", () => {
  it("listOrphans finds non-terminal children of terminal or unknown parents only", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    kernel.spawn({ id: "ghost-child", identity: { role: "worker" }, parentProcessId: "no-such-parent" });
    kernel.kill("c1", { reason: "parent death" });
    kernel.kill("g1", { reason: "already dead child" }); // terminal child of a dead parent: NOT an orphan
    spawnRunning(kernel, "g2", "c1"); // live child of the dead parent: orphan

    expect(ids(kernel.listOrphans())).toEqual(["ghost-child", "g2"]);
    expect(ids(findOrphanAgentProcesses(kernel.listProcesses()))).toEqual(["ghost-child", "g2"]);
    // c2 (live parent), root (parentless), loner-style processes are never orphans.
  });

  it("markOrphans flags once per parent-death with a typed event and no status change", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    kernel.kill("root", { reason: "parent death" });

    const affected = kernel.markOrphans();
    expect(ids(affected)).toEqual(["c1", "c2"]);
    for (const record of affected) {
      expect(record.status).toBe("running"); // no fail requested: status untouched
      expect(record.orphanedSince).toBeDefined();
      const event = record.events.at(-1);
      expect(event?.type).toBe("orphaned");
      expect(event?.fromStatus).toBe("running");
      expect(event?.toStatus).toBe("running");
      expect(event?.reason).toContain("root");
      expect(event?.seq).toBe(record.events.length - 1);
    }
    // Idempotent per parent-death: re-running affects nothing and appends nothing.
    const flaggedAt = kernel.getProcess("c1")?.orphanedSince;
    const counts = ["c1", "c2"].map((id) => kernel.getEvents(id).length);
    expect(kernel.markOrphans()).toEqual([]);
    expect(["c1", "c2"].map((id) => kernel.getEvents(id).length)).toEqual(counts);
    expect(kernel.getProcess("c1")?.orphanedSince).toBe(flaggedAt);
    // g1 is NOT flagged: its parent c1 is still alive (orphan-hood is per parent edge, not ancestry).
    expect(kernel.getProcess("g1")?.orphanedSince).toBeUndefined();
  });

  it("markOrphans({ failOrphans: true }) fails orphans with category policy by default", () => {
    const kernel = createAgentProcessKernel();
    spawnRunning(kernel, "parent");
    spawnRunning(kernel, "child", "parent");
    spawnRunning(kernel, "adoptee", "nobody");
    kernel.kill("parent", { reason: "gone" });

    const affected = kernel.markOrphans({ failOrphans: true, reason: "reaped by policy" });
    expect(ids(affected).sort()).toEqual(["adoptee", "child"]);
    for (const record of affected) {
      expect(record.status).toBe("failed");
      expect(record.endReason).toBe("reaped by policy");
      expect(record.endReasonCategory).toBe("policy");
      expect(record.orphanedSince).toBeDefined();
    }
    // Terminal now -> excluded from every future orphan scan (idempotent after fail, too).
    expect(kernel.listOrphans()).toEqual([]);
    expect(kernel.markOrphans({ failOrphans: true })).toEqual([]);
  });

  it("markOrphans honors an explicit kill-taxonomy category", () => {
    const kernel = createAgentProcessKernel();
    spawnRunning(kernel, "child", "nobody");
    const affected = kernel.markOrphans({ failOrphans: true, category: "error" });
    expect(affected[0]?.endReasonCategory).toBe("error");
  });
});

describe("process tree - retry from checkpoint (3B.7)", () => {
  it("spawns a fresh process with the same lineage, parent, and retry metadata; dead row immutable", () => {
    const kernel = createAgentProcessKernel();
    spawnRunning(kernel, "parent");
    kernel.spawn({
      id: "job",
      kind: "worker",
      identity: { role: "extractor", duty: "parse pdfs" },
      permissions: ["read:fs", "run:sandbox"],
      budget: { maxTokens: 500, maxCostUsd: 2 },
      parentProcessId: "parent",
      agentId: "agent-9",
      traceId: "trace-7",
      metadata: { attempt: "first" }
    });
    kernel.start("job");
    kernel.fail("job", "sandbox crashed");
    const deadBefore = JSON.stringify(kernel.getProcess("job"));

    const retry = retryAgentProcessFrom(kernel, "job");
    expect(retry.ref.id).not.toBe("job");
    expect(retry.status).toBe("starting");
    expect(retry.kind).toBe("worker");
    expect(retry.identity).toEqual({ role: "extractor", duty: "parse pdfs" });
    expect(retry.permissions).toEqual(["read:fs", "run:sandbox"]);
    expect(retry.budget).toEqual({ maxTokens: 500, maxCostUsd: 2 });
    expect(retry.ref.parentProcessId).toBe("parent"); // parented to the SAME parent
    expect(retry.ref.agentId).toBe("agent-9");
    expect(retry.ref.traceId).toBe("trace-7");
    expect(retry.metadata).toEqual({ attempt: "first", retryOf: "job", retryCount: 1 });
    expect(retry.spend).toEqual({
      costUsd: 0,
      tokens: 0,
      wallMs: 0,
      sandboxCpuMs: 0,
      sandboxStorageBytes: 0,
      realtimeMinutes: 0
    });
    // History is immutable: the dead process is byte-identical after the retry.
    expect(JSON.stringify(kernel.getProcess("job"))).toBe(deadBefore);
    expect(ids(listAgentProcessChildren(kernel, "parent"))).toEqual(["job", retry.ref.id]);
  });

  it("accumulates retryCount along the chain and fails closed past maxRetries", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "job", identity: { role: "w" } });
    kernel.start("job");
    kernel.kill("job", { reason: "boom" });

    let dead = kernel.getProcess("job") as AgentProcessRecord;
    for (let attempt = 1; attempt <= DEFAULT_AGENT_PROCESS_MAX_RETRIES; attempt += 1) {
      const retry = retryAgentProcessFrom(kernel, dead.ref.id);
      expect(retry.metadata?.["retryCount"]).toBe(attempt);
      expect(retry.metadata?.["retryOf"]).toBe(dead.ref.id);
      kernel.start(retry.ref.id);
      dead = kernel.fail(retry.ref.id, "still broken");
    }
    const exhausted = dead.ref.id;
    expect(codeOf(() => retryAgentProcessFrom(kernel, exhausted))).toBe("retry_limit_exceeded");
    // A caller-supplied ceiling is honored (higher lets the chain continue, 0 forbids retries).
    expect(retryAgentProcessFrom(kernel, exhausted, { maxRetries: 10 }).metadata?.["retryCount"]).toBe(4);
    expect(codeOf(() => retryAgentProcessFrom(kernel, exhausted, { maxRetries: 0 }))).toBe("retry_limit_exceeded");
  });

  it("rejects retries of non-failed/killed processes and corrupt lineage, fail-closed", () => {
    const kernel = createAgentProcessKernel();
    spawnRunning(kernel, "alive");
    kernel.spawn({ id: "done", identity: { role: "w" } });
    kernel.start("done");
    kernel.stop("done");
    kernel.spawn({ id: "corrupt", identity: { role: "w" }, metadata: { retryCount: -2 } });
    kernel.start("corrupt");
    kernel.fail("corrupt", "x");

    expect(codeOf(() => retryAgentProcessFrom(kernel, "alive"))).toBe("illegal_transition");
    expect(codeOf(() => retryAgentProcessFrom(kernel, "done"))).toBe("illegal_transition"); // graceful stop is not a retryable death
    expect(codeOf(() => retryAgentProcessFrom(kernel, "missing"))).toBe("process_not_found");
    expect(codeOf(() => retryAgentProcessFrom(kernel, "corrupt"))).toBe("invalid_argument");
    expect(codeOf(() => retryAgentProcessFrom(kernel, "corrupt", { maxRetries: 1.5 }))).toBe("invalid_argument");
  });
});

describe("process tree - snapshot/restore durability (Article XI seam)", () => {
  it("tree relations, orphan flags, and retry lineage survive a real snapshot file round-trip", () => {
    const kernel = createAgentProcessKernel();
    spawnFamily(kernel);
    // Retry lineage: g1 dies, r-g1 replaces it under the same parent c1.
    kernel.fail("g1", "flaky");
    const retried = retryAgentProcessFrom(kernel, "g1");
    kernel.start(retried.ref.id);
    // Orphans: root dies; its live children get flagged.
    kernel.kill("root", { reason: "host lost" });
    const flagged = kernel.markOrphans();
    expect(ids(flagged)).toEqual(["c1", "c2"]);
    const beforeTree = treeIds(getAgentProcessTree(kernel, "root"));
    const beforeOrphans = kernel.listOrphans().map((record) => ({ id: record.ref.id, since: record.orphanedSince }));

    // Persist to a REAL file, then rehydrate in a fresh kernel (simulated reboot).
    const snapshotPath = join(mkdtempSync(join(tmpdir(), "omega-process-tree-")), "kernel.json");
    writeFileSync(snapshotPath, JSON.stringify(kernel.snapshotKernel()), "utf8");
    const restored = restoreAgentProcessKernel(
      JSON.parse(readFileSync(snapshotPath, "utf8")) as AgentProcessKernelSnapshot
    );

    expect(treeIds(getAgentProcessTree(restored, "root"))).toEqual(beforeTree);
    expect(ids(listAgentProcessDescendants(restored, "root"))).toEqual(ids(listAgentProcessDescendants(kernel, "root")));
    expect(ids(listAgentProcessRoots(restored))).toEqual(ids(listAgentProcessRoots(kernel)));
    expect(restored.listOrphans().map((record) => ({ id: record.ref.id, since: record.orphanedSince }))).toEqual(
      beforeOrphans
    );
    const retryRow = restored.getProcess(retried.ref.id);
    expect(retryRow?.metadata).toEqual({ retryOf: "g1", retryCount: 1 });
    expect(retryRow?.ref.parentProcessId).toBe("c1");
    // Restored state is live, not a fossil: markOrphans stays idempotent and the retry chain continues.
    expect(restored.markOrphans()).toEqual([]);
    restored.fail(retried.ref.id, "still flaky");
    const next = retryAgentProcessFrom(restored, retried.ref.id);
    expect(next.metadata).toEqual({ retryOf: retried.ref.id, retryCount: 2 });
    // And the original kernel was never aliased: the pre-restart kernel is unchanged.
    expect(kernel.getProcess(retried.ref.id)?.status).toBe("running");
  });
});
