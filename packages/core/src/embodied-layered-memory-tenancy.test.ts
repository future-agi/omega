/**
 * S7 (round 0d): an agent's private slot is its own per TENANT id, never another tenant's.
 *
 * `EmbodiedLayeredMemory` keeps one slot per agent, holding that agent's LayeredMemory and so its PRIVATE scope,
 * created on first use and returned on every later call. The slot was looked up by `agentId` alone. So a caller
 * naming another `tenantId` with the same agent id got the slot the first tenant created: it recalled that tenant's
 * private episodes, and its own writes landed in that tenant's private scope. `AgentMemoryContext` says agents from
 * different tenants must never share a LayeredMemory. The slot key is now the tenant id and the agent id.
 *
 * Unchanged and documented (runtime-and-context-options.md, layered memory): the SHARED scope is one per profile,
 * and a tenant id does not fence it; use one profile per tenant. The last test pins that this fix did not change it.
 */
import { describe, expect, it } from "vitest";
import { EmbodiedLayeredMemory } from "./embodied-layered-memory.js";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";
import type { AgentMemoryContext } from "./memory-layers.js";

const allowGate: CollectiveEvidenceGate = () => ({ endorse: true, reason: "endorsed" });
const ACME: AgentMemoryContext = { agentId: "support-bot", tenantId: "acme" };
const GLOBEX: AgentMemoryContext = { agentId: "support-bot", tenantId: "globex" };
const SECRET = "acme private: the vault code for the Lisbon office is 4471";
const QUERY = "vault code Lisbon office";

async function privateContents(mem: EmbodiedLayeredMemory, ctx: AgentMemoryContext): Promise<string[]> {
  return (await mem.recallHits(QUERY, ctx, 10)).filter((hit) => hit.sourceScope === "private").map((hit) => hit.content);
}

describe("the same agent id under another tenant id never gets the first tenant's private slot", () => {
  it("B recalls nothing of A's private memory, and A still recalls it", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);

    expect(await mem.recall(QUERY, GLOBEX, 10)).toBe("");
    expect(await mem.recallHits(QUERY, GLOBEX, 10)).toEqual([]);
    expect(await privateContents(mem, ACME)).toEqual([SECRET]);
  });

  it("B's own write lands in B's private scope, not in A's", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);
    const globexNote = "globex private: the vault code for the Lisbon office is 9902";
    await mem.remember({ content: globexNote }, GLOBEX);

    expect(await privateContents(mem, GLOBEX)).toEqual([globexNote]);
    expect(await privateContents(mem, ACME)).toEqual([SECRET]);
  });

  it("B cannot promote A's private memory by its id", async () => {
    const mem = new EmbodiedLayeredMemory({ promotionGate: allowGate });
    const written = await mem.remember({ content: SECRET }, ACME);

    const attempt = await mem.promote(written.id, GLOBEX);
    expect(attempt.promoted).toBe(false);
    expect(mem.sharedState().entries).toHaveLength(0);
  });

  it.each([
    ["a tenant id in another case", { agentId: "support-bot", tenantId: "ACME" }],
    ["a tenant id with a trailing space", { agentId: "support-bot", tenantId: "acme " }],
    ["no tenant id", { agentId: "support-bot" }],
    ["an empty tenant id", { agentId: "support-bot", tenantId: "" }]
  ] as ReadonlyArray<readonly [string, AgentMemoryContext]>)("%s is another tenant (compared exactly, as the shared-scope fence compares it)", async (_name, other) => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);
    expect(await privateContents(mem, other)).toEqual([]);
  });
});

describe("positive twins", () => {
  it("the same agent in the same tenant gets its own slot back on every call", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);
    expect(await privateContents(mem, { agentId: "support-bot", tenantId: "acme" })).toEqual([SECRET]);
  });

  it("an agent that names no tenant keeps one slot, as before", async () => {
    const mem = new EmbodiedLayeredMemory();
    const ctx: AgentMemoryContext = { agentId: "default" };
    await mem.remember({ content: SECRET }, ctx);
    expect(await privateContents(mem, { agentId: "default" })).toEqual([SECRET]);
  });

  it("a tenant's promotion still rolls back through its own slot", async () => {
    const mem = new EmbodiedLayeredMemory({ promotionGate: allowGate });
    const written = await mem.remember({ content: SECRET }, ACME);
    await mem.remember({ content: "globex private: unrelated" }, GLOBEX);
    const promotion = await mem.promote(written.id, ACME);
    expect(promotion.promoted).toBe(true);
    expect(mem.sharedState().entries).toHaveLength(1);

    expect(await mem.rollback(promotion.rollbackId!)).toBe(true);
    expect(mem.sharedState().entries).toHaveLength(0);
    expect(await privateContents(mem, ACME)).toEqual([SECRET]);
  });

  it("documented and unchanged: the shared scope is one per profile, so another tenant id reads a promoted memory", async () => {
    const mem = new EmbodiedLayeredMemory({ promotionGate: allowGate });
    const written = await mem.remember({ content: SECRET }, ACME);
    expect((await mem.promote(written.id, ACME)).promoted).toBe(true);

    const hits = await mem.recallHits(QUERY, GLOBEX, 10);
    expect(hits.map((hit) => [hit.sourceScope, hit.content])).toEqual([["shared", SECRET]]);
  });
});

/**
 * PFL-R2-S7-N1: a `tenantId` that exists only on `Object.prototype` (assigned by a prototype-pollution bug elsewhere in
 * the process) is no tenant id. The slot key and the slot's policy read `tenantId` only as the context's own property,
 * so an agent context naming no tenant never lands in, or reads, the private slot of the tenant the pollution names.
 * The pollution is set inside each test and always removed in `finally`; the assertions run after it is gone.
 */
async function withPollutedTenantId<T>(tenantId: string, body: () => Promise<T>): Promise<T> {
  const proto = Object.prototype as Record<string, unknown>;
  expect(Object.hasOwn(Object.prototype, "tenantId")).toBe(false);
  try {
    proto.tenantId = tenantId;
    return await body();
  } finally {
    delete proto.tenantId;
  }
}

describe("PFL-R2-S7-N1: a tenantId found only on a polluted Object.prototype changes nothing", () => {
  const UNTENANTED: AgentMemoryContext = { agentId: "support-bot" };

  it("an agent naming no tenant recalls nothing of acme's private memory", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);

    const [text, hits] = await withPollutedTenantId("acme", async () => [
      await mem.recall(QUERY, UNTENANTED, 10),
      await mem.recallHits(QUERY, UNTENANTED, 10)
    ] as const);

    expect(text).toBe("");
    expect(hits).toEqual([]);
    expect(await privateContents(mem, ACME)).toEqual([SECRET]);
  });

  it("its write lands in its own private slot, which it keeps once the pollution is gone, and acme never sees it", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);
    const OWN = "untenanted private: the vault code for the Lisbon annex office is 9012";

    await withPollutedTenantId("acme", () => mem.remember({ content: OWN }, UNTENANTED));

    expect(await privateContents(mem, ACME)).toEqual([SECRET]);
    expect(await privateContents(mem, UNTENANTED)).toEqual([OWN]);
  });

  it("a slot created under the pollution carries no tenant in its policy: once the pollution is gone, its agent still promotes into the shared scope", async () => {
    const mem = new EmbodiedLayeredMemory({ promotionGate: allowGate });
    const OWN = "untenanted private: the vault code for the Lisbon annex office is 9012";
    const written = await withPollutedTenantId("acme", () => mem.remember({ content: OWN }, UNTENANTED));

    const outcome = await mem.promote(written.id, UNTENANTED).then((receipt) => receipt.promoted, (error: unknown) => String(error));

    expect(outcome).toBe(true);
    expect(mem.sharedState().entries).toHaveLength(1);
  });

  it("positive twin: under the same pollution acme's own context still gets acme's slot", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);
    const seen = await withPollutedTenantId("globex", () => privateContents(mem, ACME));
    expect(seen).toEqual([SECRET]);
  });
});

describe("round 5 (the pollution verify's LOW-1): a callable Object.prototype.toJSON does not merge two tenants' slots", () => {
  // JSON.stringify calls a toJSON it finds on an object or an array, inherited ones included, so with a function on
  // Object.prototype the old key `JSON.stringify([tenantId, agentId])` was the same for every tenant. The key now
  // stringifies the two ids one by one: JSON.stringify never looks up toJSON on a string.
  async function withCallableToJson<T>(body: () => Promise<T>): Promise<T> {
    const proto = Object.prototype as Record<string, unknown>;
    expect(Object.hasOwn(Object.prototype, "toJSON")).toBe(false);
    proto.toJSON = function toJSON() {
      return "X";
    };
    try {
      return await body();
    } finally {
      delete proto.toJSON;
    }
  }

  it("globex's same agent id recalls nothing of acme's private memory, and acme still does", async () => {
    const mem = new EmbodiedLayeredMemory();
    const hits = await withCallableToJson(async () => {
      await mem.remember({ content: SECRET }, ACME);
      return (await mem.recallHits(QUERY, GLOBEX, 10)).filter((hit) => hit.sourceScope === "private");
    });

    expect(hits).toEqual([]);
    expect(await privateContents(mem, GLOBEX)).toEqual([]);
    expect(await privateContents(mem, ACME)).toEqual([SECRET]);
  });

  it("under the same pollution acme's own context still gets acme's slot (the old key gave it a fresh, empty one)", async () => {
    const mem = new EmbodiedLayeredMemory();
    await mem.remember({ content: SECRET }, ACME);
    const seen = await withCallableToJson(() => privateContents(mem, ACME));
    expect(seen).toEqual([SECRET]);
  });
});
