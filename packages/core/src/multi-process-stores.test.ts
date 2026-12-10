import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileAgentMailboxStore, createAgentEndpoint, createAgentMailboxSession } from "./index.js";
import { FileSharedMemoryPlanePersistence } from "./shared-memory-plane.js";
import { raceProcesses } from "./process-race.child.js";

/**
 * Separate OS processes racing on one file-backed store. The in-process queue cannot help here, so
 * these cases fail if the cross-process directory lock goes missing.
 */
const T0 = "2026-06-01T10:00:00.000Z";
const lead = createAgentEndpoint({ id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" });
const worker = (i: number) => createAgentEndpoint({ id: `agent:w${i}`, kind: "subagent", agentId: `w${i}`, name: `W${i}` });

describe("file stores under real concurrent processes", () => {
  it("six mailbox worker processes claim 12 deliveries: each is handed to exactly one", async () => {
    const race = await raceProcesses({
      count: 6,
      env: {},
      setup: async (dir) => {
        const store = new FileAgentMailboxStore(path.join(dir, "mailbox.json"));
        await store.saveSession(createAgentMailboxSession({
          id: "s1", objective: "fan out", createdAt: T0,
          participants: [{ endpoint: lead, role: "main" }, ...Array.from({ length: 6 }, (_, i) => ({ endpoint: worker(i), role: "worker" as const }))]
        }));
        for (let n = 1; n <= 12; n++) {
          await store.appendDelivery({
            id: `d${n}`, sessionId: "s1", createdAt: T0,
            message: { id: `m${n}`, conversationId: "c", from: lead, to: worker(0), intent: "delegation", content: `job ${n}`, timestamp: T0 }
          });
        }
      },
      body: `
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const { FileAgentMailboxStore } = await import(pathToFileURL(path.join(process.env.OMEGA_RACE_SRC, "agent-mailbox.ts")).href);
        const i = process.env.OMEGA_RACE_INDEX;
        const me = { id: "agent:w" + i, kind: "subagent", agentId: "w" + i, name: "W" + i };
        const store = new FileAgentMailboxStore(path.join(process.env.OMEGA_RACE_DIR, "mailbox.json"));
        await gate();
        const mine = [];
        for (let k = 0; k < 20; k++) {
          const got = await store.claimNextDelivery({ sessionId: "s1" }, me, { now: "2026-06-01T10:05:00.000Z", leaseMs: 600000 });
          if (!got) break;
          mine.push(got.id);
        }
        process.stdout.write(JSON.stringify(mine));
      `
    });
    try {
      const all = race.outputs.flatMap((o) => JSON.parse(o) as string[]);
      expect(all.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `d${i + 1}`).sort());
      const stored = await new FileAgentMailboxStore(path.join(race.dir, "mailbox.json")).listDeliveries({ sessionId: "s1" });
      expect(stored.every((d) => d.status === "claimed" && d.attempts === 1)).toBe(true);
    } finally {
      await race.cleanup();
    }
  }, 120_000);

  it("five shared-memory processes append 6 records each and compare-and-swap one counter: no record or version is lost", async () => {
    const race = await raceProcesses({
      count: 5,
      env: {},
      setup: async (dir) => {
        const { createAgentSociety } = await import("./agent-communication.js");
        const { createSharedMemoryPlane } = await import("./shared-memory-plane.js");
        const p = createSharedMemoryPlane({
          society: createAgentSociety({ id: "soc", purpose: "p", members: [{ endpoint: { id: "ep_w0", kind: "agent", agentId: "w0" }, role: "member" }], createdAt: T0 }),
          policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc", tenantId: "t" },
          persistence: new FileSharedMemoryPlanePersistence(path.join(dir, "plane")),
          idGen: (prefix) => `${prefix}_seed`
        });
        await p.appendShared({ content: "seed", tags: ["counter"] }, { agentId: "w0", societyId: "soc", tenantId: "t" });
      },
      body: `
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const src = (f) => import(pathToFileURL(path.join(process.env.OMEGA_RACE_SRC, f)).href);
        const { createAgentSociety } = await src("agent-communication.ts");
        const { createSharedMemoryPlane, FileSharedMemoryPlanePersistence } = await src("shared-memory-plane.ts");
        const i = process.env.OMEGA_RACE_INDEX;
        const agentId = "w" + i;
        let n = 0;
        const plane = createSharedMemoryPlane({
          society: createAgentSociety({ id: "soc", purpose: "p", members: [{ endpoint: { id: "ep_w0", kind: "agent", agentId: "w0" }, role: "member" }, { endpoint: { id: "ep_" + agentId, kind: "agent", agentId }, role: "member" }], createdAt: "2026-06-01T10:00:00.000Z" }),
          policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc", tenantId: "t" },
          persistence: new FileSharedMemoryPlanePersistence(path.join(process.env.OMEGA_RACE_DIR, "plane")),
          idGen: (prefix) => prefix + "_p" + i + "_" + (++n)
        });
        const ctx = { agentId, societyId: "soc", tenantId: "t" };
        await gate();
        const versions = [];
        for (let k = 0; k < 6; k++) versions.push((await plane.appendShared({ content: "fact-" + i + "-" + k, tags: ["fact"] }, ctx)).provenance.version);
        const hits = await plane.retrieve("counter", ctx, 10);
        const seedId = hits[0].id;
        let expected = hits[0].provenance ? hits[0].provenance.version : 1;
        let won;
        for (let a = 0; a < 200 && won === undefined; a++) {
          const r = await plane.casReplace(seedId, expected, { content: "writer-" + i, tags: ["counter"] }, ctx);
          if (r && r.conflict) expected = r.actualVersion; else won = expected;
        }
        process.stdout.write(JSON.stringify({ versions, won }));
      `
    });
    try {
      const results = race.outputs.map((o) => JSON.parse(o) as { versions: number[]; won?: number });
      expect(new Set(results.flatMap((r) => r.versions)).size).toBe(30);
      const wins = results.map((r) => r.won);
      expect(wins.every((w) => typeof w === "number")).toBe(true);
      expect(new Set(wins).size).toBe(5);
      const { createAgentSociety } = await import("./agent-communication.js");
      const { createSharedMemoryPlane } = await import("./shared-memory-plane.js");
      const reader = createSharedMemoryPlane({
        society: createAgentSociety({ id: "soc", purpose: "p", members: [{ endpoint: { id: "ep_w0", kind: "agent", agentId: "w0" }, role: "member" }], createdAt: T0 }),
        policy: { scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId: "soc", tenantId: "t" },
        persistence: new FileSharedMemoryPlanePersistence(path.join(race.dir, "plane"))
      });
      const facts = await reader.retrieve("fact", { agentId: "w0", societyId: "soc", tenantId: "t" }, 100);
      expect(new Set(facts.map((f) => f.content).filter((c) => c.startsWith("fact-"))).size).toBe(30);
    } finally {
      await race.cleanup();
    }
  }, 120_000);
});
