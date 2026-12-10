// @omega/core — FileArchitectureGraphProposalQueueStore keeps every acknowledged write when reads and
// writes overlap on one file.
//
// Reads (get/list) take no lock. A read that replaces the instance's map after a save changed it loses
// that save; writers that change a snapshot read earlier (or never re-read the file) overwrite each
// other's records. Each case asserts that a fresh instance reading the file sees every proposal and
// review a call acknowledged.
//
// The same-instance case needs the readers' file reads to finish AFTER the writer's first save, so
// `readFile` from `node:fs/promises` is wrapped by a gate (the pattern of
// sandbox-executed-verifier-copy-cancel.test.ts). The gate is inert unless a test arms it, so every
// other read in this file is the real one.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileArchitectureGraphProposalQueueStore } from "./index.js";

/** Holds the next `count` reads of exactly one file, each after its contents were read, until released. */
const readGate = vi.hoisted(() => {
  let target: string | undefined;
  let remaining = 0;
  let expected = 0;
  let held = 0;
  let announceReached: (() => void) | undefined;
  let reachedPromise: Promise<void> | undefined;
  let releaseHeld: (() => void) | undefined;
  let heldPromise: Promise<void> | undefined;
  return {
    arm(file: string, count: number): void {
      target = file;
      remaining = count;
      expected = count;
      held = 0;
      reachedPromise = new Promise<void>((resolve) => {
        announceReached = resolve;
      });
      heldPromise = new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
    },
    /** Resolves once `count` reads are held. Rejects rather than hanging if they never arrive. */
    async reached(timeoutMs = 10_000): Promise<void> {
      const pending = reachedPromise;
      if (pending === undefined) throw new Error("read gate was not armed");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`only ${String(held)} of ${String(expected)} store file reads reached the gate within ${String(timeoutMs)}ms`));
            }, timeoutMs);
          })
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    release(): void {
      releaseHeld?.();
    },
    /** Disarm and let any held read finish; safe to call twice. */
    disarm(): void {
      target = undefined;
      remaining = 0;
      releaseHeld?.();
      announceReached = undefined;
      reachedPromise = undefined;
      releaseHeld = undefined;
      heldPromise = undefined;
    },
    async afterRead(file: unknown): Promise<void> {
      if (target === undefined || remaining === 0 || String(file) !== target) return;
      remaining -= 1;
      held += 1;
      const pending = heldPromise;
      if (held === expected) announceReached?.();
      await pending;
    }
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // Pass-through in every respect except that an armed gate can hold a finished read of the store file.
  const readFile = (async (file: unknown, ...rest: readonly unknown[]) => {
    const contents = await (actual.readFile as unknown as (...args: readonly unknown[]) => Promise<unknown>)(file, ...rest);
    await readGate.afterRead(file);
    return contents;
  }) as unknown as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const baseProposal = {
  protocol: "omega-architecture-graph-edit/v0",
  proposalId: "architecture-graph-edit-tool-search",
  generatedAt: "2026-05-30T16:30:00.000Z",
  agentId: "support-operator",
  blueprintId: "blueprint-support",
  sourceOrderId: "architecture-change-order-alpha",
  action: "add",
  targetKind: "tool",
  targetId: "tool_search_docs",
  label: "search_docs",
  summary: "Add tool search_docs",
  before: { tools: [] },
  after: { tools: ["search_docs"] },
  rollback: {
    action: "remove",
    summary: "Revert Add tool search_docs",
    before: { tools: ["search_docs"] },
    after: { tools: [] }
  },
  baseFingerprint: "base-fingerprint",
  afterFingerprint: "after-fingerprint",
  fingerprint: "proposal-fingerprint"
};

type Proposal = typeof baseProposal;

function proposalFor(index: number): Proposal {
  return {
    ...baseProposal,
    proposalId: `poll-${String(index)}`,
    targetId: `tool-${String(index)}`,
    fingerprint: `proposal-fingerprint-${String(index)}`
  };
}

function approvalFor(proposal: Proposal) {
  return {
    protocol: "omega-architecture-graph-edit-review/v0",
    reviewId: `review-${proposal.proposalId}`,
    generatedAt: "2026-05-30T16:31:00.000Z",
    proposalId: proposal.proposalId,
    proposalFingerprint: proposal.fingerprint,
    agentId: proposal.agentId,
    blueprintId: proposal.blueprintId,
    sourceOrderId: proposal.sourceOrderId,
    targetKind: proposal.targetKind,
    targetId: proposal.targetId,
    status: "approved",
    approved: true,
    reviewer: "operator",
    summary: `Approved ${proposal.summary}`,
    baseFingerprint: proposal.baseFingerprint,
    observedFingerprint: proposal.baseFingerprint,
    blockers: [],
    fingerprint: `review-fingerprint-${proposal.proposalId}`
  };
}

const emptyStoreFile = `${JSON.stringify({ version: 1, records: [] }, null, 2)}\n`;

async function persistedIds(storePath: string): Promise<Set<string>> {
  return new Set((await new FileArchitectureGraphProposalQueueStore(storePath).list()).map((record) => record.proposalId));
}

function rejectionsOf(results: readonly PromiseSettledResult<unknown>[]): string[] {
  return results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));
}

function fulfilledIds(results: readonly PromiseSettledResult<{ readonly proposalId: string }>[]): string[] {
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value.proposalId] : []));
}

const yieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("FileArchitectureGraphProposalQueueStore reads and writes on one file", () => {
  afterEach(() => {
    readGate.disarm();
  });

  it("keeps every acknowledged save while list() and get() poll the same store instance", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-proposal-race-"));
    try {
      const storePath = path.join(dir, "architecture-graph-proposals.json");
      await writeFile(storePath, emptyStoreFile, "utf8");
      const store = new FileArchitectureGraphProposalQueueStore(storePath);
      // The four readers' first reads of the file finish only after the first save was acknowledged.
      readGate.arm(storePath, 4);
      let stop = false;
      const firstReads: Promise<void>[] = [];
      const pollers = Array.from({ length: 4 }, (_, n) => {
        let markFirstRead!: () => void;
        firstReads.push(new Promise<void>((resolve) => {
          markFirstRead = resolve;
        }));
        return (async () => {
          let first = true;
          while (!stop) {
            if (n % 2 === 0) await store.list();
            else await store.get("poll-0");
            if (first) {
              first = false;
              markFirstRead();
            }
            // Yield to I/O between reads, so readers that never touch the file cannot starve the event loop.
            await yieldTurn();
          }
        })();
      });
      const acknowledged: string[] = [];
      try {
        await readGate.reached();
        for (let i = 0; i < 30; i++) {
          acknowledged.push((await store.saveProposal({ proposal: proposalFor(i), source: "poll-race" })).proposalId);
          if (i === 0) {
            readGate.release();
            await Promise.all(firstReads);
          }
        }
      } finally {
        stop = true;
        readGate.disarm();
        await Promise.all(pollers);
      }
      const persisted = await persistedIds(storePath);
      expect(acknowledged.filter((id) => !persisted.has(id))).toEqual([]);
      expect(persisted.size).toBe(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps every acknowledged save when one store instance saves concurrently", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-proposal-race-"));
    try {
      const storePath = path.join(dir, "architecture-graph-proposals.json");
      await writeFile(storePath, emptyStoreFile, "utf8");
      const store = new FileArchitectureGraphProposalQueueStore(storePath);
      const results = await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) => store.saveProposal({ proposal: proposalFor(i), source: "parallel-writes" }))
      );
      expect(rejectionsOf(results)).toEqual([]);
      const acknowledged = fulfilledIds(results);
      const persisted = await persistedIds(storePath);
      expect(acknowledged.filter((id) => !persisted.has(id))).toEqual([]);
      expect(persisted.size).toBe(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps every acknowledged save and review when two store instances write the same file concurrently", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-proposal-race-"));
    try {
      const storePath = path.join(dir, "architecture-graph-proposals.json");
      await writeFile(storePath, emptyStoreFile, "utf8");
      const reviewed = proposalFor(0);
      await new FileArchitectureGraphProposalQueueStore(storePath).saveProposal({ proposal: reviewed, source: "setup" });
      // Two instances stand in for two processes sharing the file.
      const a = new FileArchitectureGraphProposalQueueStore(storePath);
      const b = new FileArchitectureGraphProposalQueueStore(storePath);
      const writes = [
        a.reviewProposal(reviewed.proposalId, { review: approvalFor(reviewed), decidedAt: "2026-05-30T16:31:30.000Z" }),
        ...Array.from({ length: 30 }, (_, i) => i).slice(1).map((i) =>
          (i % 2 === 0 ? a : b).saveProposal({ proposal: proposalFor(i), source: "two-instances" })
        )
      ];
      const results = await Promise.allSettled(writes);
      expect(rejectionsOf(results)).toEqual([]);
      const acknowledged = fulfilledIds(results);
      const persisted = await persistedIds(storePath);
      expect(acknowledged.filter((id) => !persisted.has(id))).toEqual([]);
      expect(persisted.size).toBe(30);
      expect(await new FileArchitectureGraphProposalQueueStore(storePath).get(reviewed.proposalId)).toMatchObject({
        status: "approved",
        reviews: [expect.objectContaining({ reviewId: `review-${reviewed.proposalId}` })]
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps what another instance acknowledged after this instance last read the file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-proposal-race-"));
    try {
      const storePath = path.join(dir, "architecture-graph-proposals.json");
      await writeFile(storePath, emptyStoreFile, "utf8");
      const a = new FileArchitectureGraphProposalQueueStore(storePath);
      const b = new FileArchitectureGraphProposalQueueStore(storePath);
      const [p0, p1, p2] = [proposalFor(0), proposalFor(1), proposalFor(2)];
      await a.saveProposal({ proposal: p0, source: "instance-a" });
      expect((await b.list()).map((record) => record.proposalId)).toEqual([p0.proposalId]);
      // Sequential, no overlap: each call starts after the previous one was acknowledged.
      await a.reviewProposal(p0.proposalId, { review: approvalFor(p0), decidedAt: "2026-05-30T16:31:30.000Z" });
      await b.saveProposal({ proposal: p1, source: "instance-b" });
      await a.saveProposal({ proposal: p2, source: "instance-a" });
      const persisted = await persistedIds(storePath);
      expect([p0, p1, p2].map((proposal) => proposal.proposalId).filter((id) => !persisted.has(id))).toEqual([]);
      expect(await new FileArchitectureGraphProposalQueueStore(storePath).get(p0.proposalId)).toMatchObject({
        status: "approved",
        reviews: [expect.objectContaining({ reviewId: `review-${p0.proposalId}` })]
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
