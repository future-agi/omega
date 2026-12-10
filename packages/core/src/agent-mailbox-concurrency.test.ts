import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  InMemoryAgentMailboxStore,
  createAgentEndpoint,
  createAgentMailboxSession,
  isAgentMailboxGuardError,
  type AgentMailboxStore
} from "./index.js";

/**
 * The mailbox as a bus with many workers: claims are exclusive, sequences never repeat, expiry and
 * availability windows are honoured, and the same holds for both stores. Written against the
 * AgentMailboxStore interface, so each case runs on the in-memory and the file store.
 */
const lead = createAgentEndpoint({ id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" });
const workers = Array.from({ length: 6 }, (_, i) =>
  createAgentEndpoint({ id: `agent:w${i}`, kind: "subagent", agentId: `w${i}`, name: `Worker ${i}` })
);
const T0 = "2026-06-01T10:00:00.000Z";
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

async function open(store: AgentMailboxStore, id = "s1") {
  return store.saveSession(createAgentMailboxSession({
    id,
    objective: "Fan out work.",
    createdAt: T0,
    participants: [{ endpoint: lead, role: "main" }, ...workers.map((endpoint) => ({ endpoint, role: "worker" as const }))]
  }));
}
function send(store: AgentMailboxStore, n: number, extra: Record<string, unknown> = {}, sessionId = "s1") {
  return store.appendDelivery({
    id: `d${n}`,
    sessionId,
    createdAt: at(n),
    message: { id: `m${n}`, conversationId: "c", from: lead, to: workers[0]!, intent: "delegation", content: `job ${n}`, timestamp: at(n) },
    ...extra
  });
}

const dirs: string[] = [];
const factories: Array<[string, () => Promise<AgentMailboxStore>]> = [
  ["in-memory store", async () => new InMemoryAgentMailboxStore()],
  ["file store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-"));
    dirs.push(dir);
    return new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
  }]
];

describe.each(factories)("agent mailbox under concurrency (%s)", (_name, make) => {
  it("hands each of 12 queued deliveries to exactly one of 6 racing workers", async () => {
    const store = await make();
    await open(store);
    for (let n = 1; n <= 12; n++) await send(store, n);
    const claimed: Array<{ worker: string; id: string }> = [];
    await Promise.all(workers.map(async (worker) => {
      for (let turn = 0; turn < 20; turn++) { // bounded: a lease regression must fail, not spin
        const got = await store.claimNextDelivery({ sessionId: "s1" }, worker, { now: at(100), leaseMs: 60_000 });
        if (got === undefined) return;
        claimed.push({ worker: worker.id, id: got.id });
      }
    }));
    expect(claimed).toHaveLength(12);
    expect(claimed.map((c) => c.id).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `d${i + 1}`).sort());
    for (const d of await store.listDeliveries({ sessionId: "s1" })) {
      expect(d.status).toBe("claimed");
      expect(d.attempts).toBe(1);
      expect(d.claimedBy?.id).toBe(claimed.find((c) => c.id === d.id)!.worker);
    }
  }, 60_000); // file-backed stores race on disk: slow under coverage or a loaded host

  it("gives concurrent appends distinct, gap-free sequence numbers", async () => {
    const store = await make();
    await open(store);
    await Promise.all(Array.from({ length: 10 }, (_, i) => send(store, i + 1)));
    const seqs = (await store.listDeliveries({ sessionId: "s1" })).map((d) => d.sequence).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("does not claim a delivery before availableAt, after expiresAt, or while the lease is live", async () => {
    const store = await make();
    await open(store);
    await send(store, 1, { availableAt: at(500) });
    await send(store, 2, { expiresAt: at(50) });
    expect(await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(100) })).toBeUndefined();
    expect((await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(600) }))?.id).toBe("d1");
    // lease (default 300 s) still live at +100 s: nobody else may take it
    expect(await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(700) })).toBeUndefined();
  });

  it("re-delivers after the lease ends, counting attempts, and then only the new holder may acknowledge", async () => {
    const store = await make();
    await open(store);
    await send(store, 1);
    await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(10), leaseMs: 5_000 });
    const second = await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(20), leaseMs: 5_000 });
    expect(second).toMatchObject({ attempts: 2, claimedBy: { id: workers[1]!.id } });
    const stale = store.acknowledgeDelivery("d1", { by: workers[0]!, status: "handled", at: at(21), summary: "late" });
    await expect(stale).rejects.toSatisfy(isAgentMailboxGuardError);
    expect((await store.getDelivery("d1"))?.status).toBe("claimed");
    const ok = await store.acknowledgeDelivery("d1", { by: workers[1]!, status: "handled", at: at(22), summary: "done" });
    expect(ok.status).toBe("acknowledged");
    // acknowledged work is never claimable again
    expect(await store.claimNextDelivery({ sessionId: "s1" }, workers[2]!, { now: at(9999) })).toBeUndefined();
  });

  it("refuses deliveries to an unknown or closed session, and a closed one stays refused", async () => {
    const store = await make();
    await expect(send(store, 1, {}, "nope")).rejects.toThrow(/not found/);
    await open(store);
    await store.closeSession("s1");
    await expect(send(store, 2)).rejects.toSatisfy(isAgentMailboxGuardError);
    await expect(store.acknowledgeDelivery("missing", { by: lead, status: "handled", at: at(1), summary: "x" })).rejects.toThrow(/not found/);
  });

  it("keeps two sessions apart: a claim filtered on one never takes the other's work", async () => {
    const store = await make();
    await open(store, "s1");
    await open(store, "s2");
    await send(store, 1, {}, "s2");
    expect(await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(5) })).toBeUndefined();
    expect((await store.claimNextDelivery({ sessionId: "s2" }, workers[0]!, { now: at(5) }))?.id).toBe("d1");
  });

  it("a retry of an append must repeat the sequence and createdAt: the same id alone is an identity conflict", async () => {
    const store = await make();
    await open(store);
    await send(store, 1);
    // documented contract (agent-mailbox-options.md): a pinned id does not replace the other identity fields
    await expect(send(store, 1)).rejects.toThrow(/identity conflict/);
    expect(await store.listDeliveries({ sessionId: "s1" })).toHaveLength(1);
  });

  it("the same id with different content is refused and leaves the stored delivery untouched", async () => {
    const store = await make();
    await open(store);
    const first = await send(store, 1);
    await expect(store.appendDelivery({
      id: "d1", sessionId: "s1", createdAt: first.createdAt, sequence: first.sequence,
      message: { ...first.message, content: "tampered" }
    })).rejects.toThrow(/identity conflict/);
    expect((await store.getDelivery("d1"))?.message.content).toBe("job 1");
  });

  it("a re-append of the identical delivery after a claim returns the claimed record, not a reset one", async () => {
    const store = await make();
    await open(store);
    const first = await send(store, 1);
    await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(5), leaseMs: 60_000 });
    const again = await store.appendDelivery({ id: "d1", sessionId: "s1", createdAt: first.createdAt, sequence: first.sequence, message: first.message });
    expect(again).toMatchObject({ status: "claimed", attempts: 1 });
    expect(await store.listDeliveries({ sessionId: "s1" })).toHaveLength(1);
    expect((await store.getDelivery("d1"))).toMatchObject({ status: "claimed", attempts: 1, claimedBy: { id: workers[0]!.id } });
  });

  it("an append with no id is never deduplicated: two identical sends make two rows", async () => {
    const store = await make();
    await open(store);
    const m = { id: "m", conversationId: "c", from: lead, to: workers[0]!, intent: "delegation" as const, content: "same", timestamp: at(1) };
    await store.appendDelivery({ sessionId: "s1", createdAt: at(1), message: m });
    await store.appendDelivery({ sessionId: "s1", createdAt: at(1), message: m });
    expect(await store.listDeliveries({ sessionId: "s1" })).toHaveLength(2);
  });

  it("a lease ends exactly at leaseMs: one second before it nobody else may claim, at it another worker may", async () => {
    const store = await make();
    await open(store);
    await send(store, 1);
    await store.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(10), leaseMs: 5_000 });
    expect(await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(14) })).toBeUndefined();
    expect((await store.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(15), leaseMs: 5_000 }))?.id).toBe("d1");
  });
});

describe("agent mailbox file persistence", () => {
  it("a claim made by one store instance is seen, and respected, by another on the same file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-"));
    dirs.push(dir);
    const file = path.join(dir, "m.json");
    const a = new FileAgentMailboxStore(file);
    const b = new FileAgentMailboxStore(file);
    await open(a);
    await send(a, 1);
    expect((await a.claimNextDelivery({ sessionId: "s1" }, workers[0]!, { now: at(5), leaseMs: 60_000 }))?.id).toBe("d1");
    expect(await b.claimNextDelivery({ sessionId: "s1" }, workers[1]!, { now: at(6) })).toBeUndefined();
    expect((await b.getDelivery("d1"))?.claimedBy?.id).toBe(workers[0]!.id);
  });
});

import { afterAll } from "vitest";
afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
