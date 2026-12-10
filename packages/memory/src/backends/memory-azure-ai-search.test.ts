import { describe, expect, it } from "vitest";

import {
  AzureAISearchMemoryStore,
  azureSearchDecodeKeyToken,
  azureSearchIndexPrefix,
  azureSearchKeyToken,
  azureSearchVectorDocKey,
  createAzureSearchFetchClient,
  type AzureSearchHttpClient
} from "./memory-azure-ai-search.js";
import { createAzureAISearchFakeService } from "./memory-azure-ai-search-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryEmbedder } from "../embedding.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * THE AZURE AI SEARCH ROW: wiring proofs against the fail-closed fake, and the conformance kit run
 * that makes the row **KIT-PASS(FAKE)** — the kit's full bar (byte-identity, six falsifier arms
 * red, tenancy with a firing canary and a held clamp), bought against
 * `memory-azure-ai-search-fake.ts` rather than a daemon, because no measurement host here can run
 * one. A fake proves the DRIVER — request shapes, the quote-free OData grammar, the seam — and is
 * NEVER conflated with a daemon-proven PASS; the real-service behaviors the fake cannot carry
 * (near-real-time visibility, auth, throttling) belong to `memory-azure-ai-search.live.test.ts`,
 * which skips visibly without credentials.
 */

const EMBEDDER = createForgeEmbedder(8);

const RECORD: MemoryRecord = {
  id: "mem_fixed_1",
  scope: "agent",
  agentId: "agent-a",
  content: "supplier scheduling note",
  tags: ["ops"],
  importance: 0.5,
  createdAt: "2026-08-08T00:00:00.000Z",
  updatedAt: "2026-08-08T00:00:00.000Z"
};

describe("azureSearchIndexPrefix", () => {
  it("lowercases (index names are lower-only) and refuses what the service would refuse", () => {
    expect(azureSearchIndexPrefix("Kit-12")).toBe("kit-12");
    expect(azureSearchIndexPrefix("omega_memory")).toBe("omega_memory");
    expect(() => azureSearchIndexPrefix("-leading")).toThrow(/reject/);
    expect(() => azureSearchIndexPrefix("a--b")).toThrow(/reject/);
    expect(() => azureSearchIndexPrefix("a__b")).toThrow(/reject/);
    expect(() => azureSearchIndexPrefix("trailing-")).toThrow(/reject/);
    expect(() => azureSearchIndexPrefix("has space")).toThrow(/reject/);
    expect(() => azureSearchIndexPrefix("a".repeat(121))).toThrow(/reject/);
  });
});

describe("azureSearchKeyToken", () => {
  it("emits only the documented key charset, never a leading underscore, and round-trips", () => {
    for (const raw of ["mem_1", "a'b", "c,d", "e|f", "with space", "naïve-é", "_underscore", ""]) {
      const token = azureSearchKeyToken(raw);
      expect(token).toMatch(/^k[A-Za-z0-9_-]*$/);
      expect(azureSearchDecodeKeyToken(token)).toBe(raw);
    }
  });

  it("pairs (space, record) INJECTIVELY — `=` never occurs inside an unpadded base64url half", () => {
    expect(azureSearchVectorDocKey("a=b", "c")).not.toBe(azureSearchVectorDocKey("a", "b=c"));
    expect(azureSearchVectorDocKey("space", "mem_1")).toBe(`${azureSearchKeyToken("space")}=${azureSearchKeyToken("mem_1")}`);
    expect(azureSearchVectorDocKey("space", "mem_1")).toMatch(/^[A-Za-z0-9=_-]+$/);
  });
});

describe("createAzureSearchFetchClient", () => {
  interface Fetched {
    url: string;
    headers: Record<string, string>;
  }
  function recordingFetch(status = 200, payload = "{}"): { fetched: Fetched[]; fetch: typeof fetch } {
    const fetched: Fetched[] = [];
    const impl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
      fetched.push({ url: String(input), headers: init?.headers ?? {} });
      return new Response(payload, { status });
    }) as unknown as typeof fetch;
    return { fetched, fetch: impl };
  }

  it("appends api-version to every path and sends the api-key header", async () => {
    const { fetched, fetch } = recordingFetch();
    const client = createAzureSearchFetchClient({ endpoint: "https://svc.search.windows.net/", apiKey: "SECRET", fetch });
    await client.request("GET", "/indexes('x')");
    await client.request("GET", "/indexes('x')/docs?a=1");
    expect(fetched[0]?.url).toBe("https://svc.search.windows.net/indexes('x')?api-version=2024-07-01");
    expect(fetched[1]?.url).toBe("https://svc.search.windows.net/indexes('x')/docs?a=1&api-version=2024-07-01");
    expect(fetched[0]?.headers["api-key"]).toBe("SECRET");
  });

  it("throws with the status and body on a non-2xx", async () => {
    const { fetch } = recordingFetch(403, '{"error":{"message":"Forbidden"}}');
    const client = createAzureSearchFetchClient({ endpoint: "https://svc.search.windows.net", apiKey: "QUERY-ONLY", fetch });
    await expect(client.request("PUT", "/indexes('x')", { name: "x" })).rejects.toThrow(/403.*Forbidden/s);
  });
});

describe("AzureAISearchMemoryStore wiring (fail-closed fake)", () => {
  it("refuses to open without a transport — a SaaS backend has no localhost default", async () => {
    await expect(AzureAISearchMemoryStore.open({ embedder: null, lexical: null })).rejects.toThrow(/transport/);
  });

  it("creates both indexes with a sortable key and a non-filterable document field", async () => {
    const service = createAzureAISearchFakeService();
    await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: null, lexical: null });
    expect(service.indexNames()).toEqual(["kit-records", "kit-vectors"]);
    const creates = service.calls.filter((call) => call.method === "PUT");
    const fields = (creates[0]?.body as { fields: { name: string; key?: boolean; sortable?: boolean; filterable?: boolean }[] }).fields;
    expect(fields.find((field) => field.name === "id")?.key).toBe(true);
    expect(fields.find((field) => field.name === "id")?.sortable).toBe(true);
    expect(fields.find((field) => field.name === "document")?.filterable).toBe(false);
  });

  it("writes the record VERBATIM: the stored document is the exact bytes of JSON.stringify(record)", async () => {
    const service = createAzureAISearchFakeService();
    const store = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: null, lexical: null });
    await store.putExact(RECORD);
    const doc = service.documents("kit-records").get(azureSearchKeyToken(RECORD.id));
    expect(doc?.document).toBe(JSON.stringify(RECORD));
    const batch = service.calls.find((call) => call.path === "/indexes('kit-records')/docs/search.index");
    expect((batch?.body as { value: { "@search.action": string }[] }).value[0]?.["@search.action"]).toBe("mergeOrUpload");
  });

  it("surfaces a per-item failure (the 207 class) instead of reporting a silent success", async () => {
    const failing: AzureSearchHttpClient = {
      async request(_method, path) {
        if (path.endsWith("search.index")) {
          return { value: [{ key: "k", status: false, statusCode: 400, errorMessage: "invalidDocument" }] };
        }
        return { value: [] };
      }
    };
    const store = await AzureAISearchMemoryStore.open({ client: failing, indexPrefix: "kit", embedder: null, lexical: null });
    await expect(store.putExact(RECORD)).rejects.toThrow(/invalidDocument/);
  });

  it("pushes the embedder space AND admitted ids down as the quote-free grammar, and hostile ids cannot bend it", async () => {
    const service = createAzureAISearchFakeService();
    const store = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: EMBEDDER, lexical: null });
    await store.putExact(RECORD);
    // Two ids full of OData metacharacters: raw, either would break a quoted literal.
    const hostileIds = ["mem'break", "mem,split"];
    const served = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id, ...hostileIds] });
    expect(served?.matches).toEqual([]); // nothing indexed yet — but every request PARSED, hostile ids included
    const search = service.calls.filter((call) => call.path === "/indexes('kit-vectors')/docs/search.post.search").pop();
    const filter = (search?.body as { filter: string }).filter;
    expect(filter).toBe(
      `space eq '${azureSearchKeyToken(EMBEDDER.id!)}' and search.in(recordId, '${[RECORD.id, ...hostileIds]
        .map((id) => azureSearchKeyToken(id))
        .join(",")}', ',')`
    );
    // Round-trip: after indexing, the hostile ids come back as the RAW ids they are.
    await store.indexVectors();
    const again = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id, ...hostileIds] });
    expect(again?.matches.map((match) => match.id)).toEqual([RECORD.id]);
  });

  it("pages with `orderby id asc` + `id gt` keyset — never `skip` (the service caps it at 100k)", async () => {
    const service = createAzureAISearchFakeService();
    const store = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: null, lexical: null });
    for (let i = 0; i < 205; i += 1) {
      await store.putExact({ ...RECORD, id: `mem_page_${String(i).padStart(3, "0")}` });
    }
    service.calls.length = 0;
    expect((await store.list()).length).toBe(205);
    const searches = service.calls.filter((call) => call.path === "/indexes('kit-records')/docs/search.post.search");
    expect(searches.length).toBeGreaterThan(1);
    expect((searches[0]?.body as { filter?: unknown }).filter).toBeUndefined();
    expect((searches[1]?.body as { filter?: string }).filter).toMatch(/^id gt 'k[A-Za-z0-9_-]+'$/);
    expect(searches.every((call) => (call.body as { skip?: unknown }).skip === undefined)).toBe(true);
  });

  it("deletes a record's vectors in EVERY embedder space, not only the current one", async () => {
    const service = createAzureAISearchFakeService();
    const otherSpace: MemoryEmbedder = { id: "second-space", embed: async () => [1, 0, 0, 0, 0, 0, 0, 0] };
    const first = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: EMBEDDER, lexical: null });
    await first.putExact(RECORD);
    await first.indexVectors();
    const second = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: otherSpace, lexical: null });
    await second.indexVectors();
    expect(service.documents("kit-vectors").size).toBe(2);
    await second.delete(RECORD.id);
    expect(service.documents("kit-vectors").size).toBe(0);
    expect(service.documents("kit-records").size).toBe(0);
  });

  it("declines (⇒ in-process fallback) with no embedder and with an empty admitted set", async () => {
    const service = createAzureAISearchFakeService();
    const noEmbedder = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit-a", embedder: null, lexical: null });
    expect(await noEmbedder.vectorSearch({ text: "x", recordIds: ["a"] })).toBeUndefined();
    const empty = await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit-b", embedder: EMBEDDER, lexical: null });
    expect(await empty.vectorSearch({ text: "x", recordIds: [] })).toBeUndefined();
  });

  it("vectors survive a reopen: a second store on the same indexes re-embeds nothing", async () => {
    const service = createAzureAISearchFakeService();
    const open = () =>
      AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: EMBEDDER, graph: true, lexical: true });
    const first = await open();
    await first.put({ scope: "agent", agentId: "restart", content: "durable vector proof", tags: [], importance: 0.5 });
    expect(await first.indexVectors()).toBe(1);
    const second = await open();
    expect(await second.indexVectors()).toBe(0);
    const query = { text: "durable vector proof", scopes: ["agent" as const], agentId: "restart", limit: 5 };
    expect(JSON.stringify(await second.search(query))).toBe(JSON.stringify(await first.search(query)));
  });
});

describe("AzureAISearchMemoryStore conformance — the KIT-PASS(FAKE) row", () => {
  it("meets the full bar on the fake transport: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const KIT_EMBEDDER = createForgeEmbedder(32);
    const service = createAzureAISearchFakeService();
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "azure-ai-search(fake)",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `kit-azure-${counter}`;
          const store = await AzureAISearchMemoryStore.open({ ...legs, client: service.client, indexPrefix: prefix });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string by 1e-9 OUT OF BAND — the
        // fake's live document map, not the store's API — so a green base arm is provably reading
        // what the (fake) service stores rather than a shadow this process kept.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const doc = service.documents(`${prefix}-vectors`).get(azureSearchVectorDocKey(KIT_EMBEDDER.id!, recordId));
          if (doc === undefined || typeof doc.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(doc.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          doc.exact = JSON.stringify(vector);
          return true;
        }
      },
      { embedder: KIT_EMBEDDER, graph: true, lexical: true }
    );

    // Printed so the lane's report can quote the kit output verbatim from the suite run.
    console.log(`AZURE-AI-SEARCH KIT REPORT ${JSON.stringify(report)}`);

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS"); // the ROW label stays KIT-PASS(FAKE): kit PASS, fake transport
    expect(report.legsMode).toBe("full");
    expect(report.arms.find((arm) => arm.arm === "base")?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      expect(report.arms.find((candidate) => candidate.arm === falsifier)?.identical, `${falsifier} must go red`).toBe(false);
    }
    for (const leg of ["legs-alive-embedding", "legs-alive-graph", "legs-alive-lexical"]) {
      expect(report.arms.find((candidate) => candidate.arm === leg)?.identical, `${leg} must show the leg moving`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 120_000);

  it("the fake is fail-closed: a filter outside the driver's grammar is REFUSED, not shrugged at", async () => {
    const service = createAzureAISearchFakeService();
    await AzureAISearchMemoryStore.open({ client: service.client, indexPrefix: "kit", embedder: null, lexical: null });
    const probe = (filter: string) =>
      service.client.request("POST", "/indexes('kit-records')/docs/search.post.search", {
        search: "*",
        orderby: "id asc",
        select: "id",
        top: 10,
        filter
      });
    await expect(probe("id eq 'has space'")).rejects.toThrow(/token charset/);
    await expect(probe("id eq 'quote''d'")).rejects.toThrow(/grammar|charset/);
    await expect(probe("id eq 'a' or id eq 'b'")).rejects.toThrow(/grammar/);
    await expect(probe("not (id eq 'a')")).rejects.toThrow(/grammar/);
    // ...and a well-formed clause on a NON-filterable field is refused too.
    await expect(probe("document eq 'x'")).rejects.toThrow(/not filterable/);
  });
});
