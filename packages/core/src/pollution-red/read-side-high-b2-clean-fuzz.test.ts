/**
 * P-POLL B2.2: on a clean Object.prototype the own-property reads in core's SQLite recall SQL (PP-44) and LayeredMemory's
 * fences (PP-41) change nothing. A seeded fuzz drives both and hashes every outcome (the recall statements and their
 * parameters, the hits, every retrieve, write and promote, refusals included) into one SHA-256 per family. The expected
 * digests were printed by this file at b55b3411c (P-POLL B2.1), before the fix. Record ids and timestamps are minted at
 * random, so outcomes are hashed by content.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryQuery } from "@omega/memory";
import { afterEach, describe, expect, it } from "vitest";
import { assertObjectPrototypeClean } from "../../../../scripts/lib/pollution-harness.mjs";
import type { CollectiveLessonInput } from "../collective-knowledge.js";
import { createLayeredMemory, type AgentMemoryContext, type LayeredMemoryPolicy, type MemoryLayer } from "../memory-layers.js";
import { SqliteMemoryStore } from "../sqlite.js";

/** The digests this file printed at b55b3411c (P_POLL_B2_PRINT=1 prints the current ones). */
const EXPECTED: Readonly<Record<string, string>> = {
  // Re-recorded for c7bdcc3c/7d633743 (per-scope UNION ALL INDEXED BY recall SQL); hits equal InMemoryMemoryStore's on all 180 queries. Before: 7dc87861.
  sqliteSearch: "147676bc86ef6be4282137a6109c8e684063657fdb6a0bbcd113b7395e6d4004",
  layered: "5917bdb5497a06fb7d87e5bb63d0304a6f5ac8506988d07698cab250e4ab6c06"
};

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

class Digest {
  private readonly hash = createHash("sha256");
  add(value: unknown): void {
    this.hash.update(JSON.stringify(value === undefined ? "<undefined>" : value) + "\n");
  }
  async addOutcome(run: () => unknown): Promise<void> {
    try {
      this.add({ ok: await run() });
    } catch (error) {
      this.add({ error: (error as Error).name, code: (error as { code?: unknown }).code ?? null, message: (error as Error).message });
    }
  }
  hex(): string {
    return this.hash.digest("hex");
  }
}

const SCOPES = ["user", "org", "workspace", "agent", "session", "global"] as const;
const IDS: Readonly<Record<string, readonly string[]>> = {
  ownerId: ["ada", "bob"],
  orgId: ["acme", "globex"],
  workspaceId: ["w1", "w2"],
  agentId: ["a1", "a2"],
  sessionId: ["s1", "s2"]
};
const BINDING = { user: "ownerId", org: "orgId", workspace: "workspaceId", agent: "agentId", session: "sessionId" } as const;

const families: Record<string, () => Promise<string>> = {
  async sqliteSearch() {
    const rand = mulberry32(0xb2_27);
    const digest = new Digest();
    for (let index = 0; index < 12; index += 1) {
      const dir = await mkdtemp(path.join(tmpdir(), "p-poll-b2-fuzz-"));
      dirs.push(dir);
      const store = await SqliteMemoryStore.open(path.join(dir, "memory.db"));
      const statements: unknown[] = [];
      const db = (store as unknown as { db: { prepare(sql: string): { all(...params: unknown[]): unknown[] } } }).db;
      const prepare = db.prepare.bind(db);
      db.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes("recall_rowid")) return statement;
        return { all: (...params: unknown[]) => { statements.push([sql, params]); return statement.all(...params); } };
      };
      for (let n = 0; n < 10; n += 1) {
        const scope = pick(rand, SCOPES);
        const input: Record<string, unknown> = { scope, content: `vault note ${index * 10 + n}`, tags: [], importance: 0.5 };
        for (const [field, names] of Object.entries(IDS)) if (rand() < 0.4) input[field] = pick(rand, names);
        if (scope !== "global") input[BINDING[scope]] = pick(rand, IDS[BINDING[scope]]!);
        await digest.addOutcome(async () => (await store.put(input as never)).content);
      }
      for (let n = 0; n < 15; n += 1) {
        const query: Record<string, unknown> = { text: "vault note", scopes: SCOPES.filter(() => rand() < 0.5), limit: 20 };
        for (const [field, names] of Object.entries(IDS)) {
          const roll = rand();
          if (roll < 0.45) continue;
          if (roll < 0.52) query[field] = undefined;
          else if (roll < 0.57) query[field] = null;
          else if (roll < 0.6) query[field] = "";
          else query[field] = pick(rand, names);
        }
        if (rand() < 0.15) query.kinds = ["fact"];
        statements.length = 0;
        await digest.addOutcome(async () => ({
          hits: (await store.search(query as unknown as MemoryQuery)).map((hit) => hit.record.content).sort(),
          statements: [...statements]
        }));
      }
    }
    return digest.hex();
  },
  async layered() {
    const rand = mulberry32(0xb2_28);
    const digest = new Digest();
    const LAYERS: readonly MemoryLayer[] = ["private", "society", "shared"];
    for (let index = 0; index < 150; index += 1) {
      const scopes: Record<string, unknown> = {};
      for (const layer of LAYERS) {
        const roll = rand();
        if (roll < 0.2) continue;
        const perms: Record<string, unknown> = {};
        if (rand() < 0.85) perms.read = rand() < 0.75;
        if (rand() < 0.85) perms.write = rand() < 0.75;
        scopes[layer] = perms;
      }
      const policy: Record<string, unknown> = { scopes };
      if (rand() < 0.6) policy.societyId = pick(rand, ["team-alpha", "team-beta"]);
      if (rand() < 0.6) policy.tenantId = pick(rand, ["tenant-1", "tenant-2"]);
      const seen: unknown[] = [];
      const written: { scope: MemoryLayer; id: string; content: string }[] = [];
      let tick = 1_000_000;
      const gate = rand() < 0.8 ? (input: CollectiveLessonInput) => {
        const { at: _at, ...provenance } = input.provenance as unknown as Record<string, unknown>; // `at` is the wall clock
        let text = JSON.stringify([input.claim, provenance]);
        for (const entry of written) text = text.split(entry.id).join(`<${entry.content}>`); // minted ids, by content
        seen.push(text);
        return { endorse: rand() < 0.7, reason: "fuzz" } as never;
      } : undefined;
      const mem = createLayeredMemory(policy as unknown as LayeredMemoryPolicy, { backend: { now: () => (tick += 1000) }, ...(gate === undefined ? {} : { promotionGate: gate }) });
      const contexts: AgentMemoryContext[] = Array.from({ length: 3 }, (_, n) => {
        const ctx: Record<string, unknown> = { agentId: `agent-${n}` };
        if (rand() < 0.6) ctx.societyId = pick(rand, ["team-alpha", "team-beta"]);
        if (rand() < 0.6) ctx.tenantId = pick(rand, ["tenant-1", "tenant-2"]);
        return ctx as unknown as AgentMemoryContext;
      });
      for (let n = 0; n < 6; n += 1) {
        const ctx = pick(rand, contexts);
        const scope = pick(rand, LAYERS);
        const content = `vault note ${index * 6 + n}`;
        await digest.addOutcome(async () => {
          const saved = await mem.write({ content, tags: ["vault"], importance: 0.5 }, ctx, scope);
          written.push({ scope: saved.scope, id: saved.id, content });
          return [saved.scope, content];
        });
      }
      for (const ctx of contexts) {
        await digest.addOutcome(async () => (await mem.retrieve("vault note", ctx, 20)).map((hit) => `${hit.sourceScope}:${hit.content}`).sort());
      }
      for (let n = 0; n < 3 && written.length > 0; n += 1) {
        const target = pick(rand, written);
        const to = pick(rand, LAYERS);
        const ctx = pick(rand, contexts);
        await digest.addOutcome(async () => {
          const result = await mem.promote(target.id, target.scope, to, ctx);
          return { promoted: result.promoted, reason: result.reason?.split(target.id).join("<id>") ?? null };
        });
      }
      digest.add(seen);
    }
    return digest.hex();
  }
};

describe("P-POLL B2.2: a clean Object.prototype gives core's recall SQL and LayeredMemory the same outcomes as b55b3411c (seeded fuzz)", () => {
  for (const [name, run] of Object.entries(families)) {
    it(`${name}: seeded cases hash to the digest recorded at b55b3411c`, async () => {
      assertObjectPrototypeClean();
      const digest = await run();
      if (process.env.P_POLL_B2_PRINT) console.log(`P_POLL_B2_DIGEST ${name} ${digest}`);
      expect(digest).toBe(EXPECTED[name]);
      assertObjectPrototypeClean();
    });
  }
});
