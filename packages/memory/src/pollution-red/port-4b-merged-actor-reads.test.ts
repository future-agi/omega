/**
 * Port round 4b, the no-proto-reads regeneration: S4c's actor boundary came into the tenancy gate
 * files with plain reads of an options object's `actor` and of the actor's `agentId` and `userId` (the 28 drivers' `put`,
 * the held-id repair) and R1-memory's pgvector admission filter read a query's tenant ids plainly. The port reads them as
 * own fields; each case is red at the port head before that change. Each runs its control on a clean prototype first; the
 * polluted run must equal it.
 *
 * - A driver's `put` (Qdrant here, the same line in all 28) never checks an inherited actor: a put whose options hold no
 *   actor of their own writes the record whatever `Object.prototype.actor` holds.
 * - The held-id repair with `apply` and no actor of its own is refused, whatever actor `Object.prototype` names.
 * - The pgvector admission filter holds the query's own tenant ids only.
 */
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { QdrantMemoryStore, type QdrantHttpClient } from "../backends/memory-qdrant.js";
import { pgVectorAdmissionFilter } from "../backends/memory-pgvector-candidates.js";
import { repairMemoryHeldTenantIds } from "../stores/memory-held-tenant-ids.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryQuery, MemoryRecord } from "../types.js";

const CONTROL = "control, clean prototype";
const AT = "2026-10-24T00:00:00.000Z";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

/** A Qdrant client that answers every call, so `open()` and `put()` complete; it records the upserted ids. */
function fakeQdrant(upserted: string[]): QdrantHttpClient {
  return {
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      if (path.endsWith("/exists")) return { result: { exists: false } };
      if (path.endsWith("/scroll")) return { result: { points: [], next_page_offset: null } };
      if (method === "PUT" && path.includes("/points")) {
        for (const point of (body as { points?: { payload?: { record?: string } }[] } | undefined)?.points ?? []) {
          const record = point.payload?.record;
          if (typeof record === "string") upserted.push((JSON.parse(record) as MemoryRecord).content);
        }
      }
      return { result: {} };
    }
  };
}

const held = (id: string): MemoryRecord =>
  ({ id, scope: "user", ownerId: "ada", orgId: ["acme"], content: `held (${id})`, tags: [], importance: 0.5, createdAt: AT, updatedAt: AT }) as unknown as MemoryRecord;

describe("port 4b: the merged actor and admission reads never take a field from Object.prototype", () => {
  for (const mode of MODES) {
    it(`${mode.name} a driver's put with options of its own never checks an inherited actor`, async () => {
      const run = async (): Promise<string> => {
        const upserted: string[] = [];
        const store = await QdrantMemoryStore.open({ client: fakeQdrant(upserted) });
        return store.put({ scope: "agent", agentId: "agent-a", content: "supplier note", tags: [], importance: 0.5 }, {})
          .then(() => `put: ${upserted.join(",")}`, (error: Error) => `threw: ${error.message}`);
      };
      const clean = await run();
      expect(clean, CONTROL).toBe("put: supplier note");
      expect(await withPollution(mode.options({ actor: { agentId: 7 } }), run)).toBe(clean);
    });

    it(`${mode.name} the held-id repair with no actor of its own is refused`, async () => {
      const run = async (): Promise<string> => {
        const store = new InMemoryMemoryStore({ embedder: null, lexical: null, tenancy: "multi-tenant" });
        (store as unknown as { records: Map<string, MemoryRecord> }).records.set("mem-held", held("mem-held"));
        return repairMemoryHeldTenantIds(store, { rewrites: { "mem-held": { orgId: "acme" } }, apply: true })
          .then((report) => `rewrote: ${report.rewritten.map((item) => item.id).join(",")}`, (error: Error) => `threw: ${error.message}`);
      };
      const clean = await run();
      expect(clean, CONTROL).toMatch(/^threw: .*needs an actor with an agentId or a userId/u);
      expect(await withPollution(mode.options({ actor: { userId: "intruder" } }), run)).toBe(clean);
    });

    it(`${mode.name} the pgvector admission filter holds only the query's own tenant ids`, async () => {
      const run = (): unknown => pgVectorAdmissionFilter({ text: "x", scopes: ["user"], ownerId: "ada" } as MemoryQuery);
      expect(run(), CONTROL).toEqual({ scopes: ["user"], ownerId: "ada" });
      expect(await withPollution(mode.options({ orgId: "org-victim", workspaceId: "w-victim" }), async () => run())).toEqual(run());
    });
  }
});
