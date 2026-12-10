import { describe, expect, it } from "vitest";

import type { ElasticHttpClient } from "./memory-elastic.js";
import {
  OpenSearchMemoryStore,
  assertOpenSearchDistribution,
  createOpenSearchFetchClient
} from "./memory-opensearch.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the OpenSearch wrapper's DELTAS, against a recording fake — NOT the equivalence
 * evidence, for the reason every sibling driver's fake-backed twin states: a fake returns what this
 * file imagines the server returns. The real claims are measured by
 * `memory-opensearch.docker.test.ts` (the conformance kit against a live OpenSearch daemon), which
 * skips honestly when no daemon answers.
 *
 * What is deliberately tested here is exactly what this module ADDS over `memory-elastic.ts`: the
 * open-time distribution refusal (the version delta), the Basic-only auth surface (the auth delta),
 * and the delegation being COMPLETE — a wrapper that forgot `putExact` could not be seeded by the
 * kit, and one that forgot `vectorSearch` would silently drop out of `MemoryVectorSource` and lose
 * the CLAMP world without any test going red.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly contentType?: string;
}

const OPENSEARCH_ROOT = { version: { distribution: "opensearch", number: "2.19.0" } };
/** What a real Elasticsearch 8 root looks like from this check's point of view: a `version` block
 * with NO `distribution` field. */
const ELASTICSEARCH_ROOT = { version: { number: "8.15.3", build_flavor: "default" } };

function recordingClient(answer: (call: Call) => unknown = () => undefined): ElasticHttpClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async request(method: string, path: string, body?: unknown, contentType?: string): Promise<unknown> {
      const call: Call = {
        method,
        path,
        ...(body !== undefined ? { body } : {}),
        ...(contentType !== undefined ? { contentType } : {})
      };
      calls.push(call);
      const answered = answer(call);
      if (answered !== undefined) {
        return answered;
      }
      if (path === "/") {
        return OPENSEARCH_ROOT;
      }
      return path.includes("_search") ? { hits: { hits: [] } } : { acknowledged: true };
    }
  };
}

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

describe("assertOpenSearchDistribution — the version delta, enforced rather than documented", () => {
  it("accepts an OpenSearch root and reports which version answered", async () => {
    const client = recordingClient();
    await expect(assertOpenSearchDistribution(client)).resolves.toBe("2.19.0");
    expect(client.calls).toEqual([{ method: "GET", path: "/" }]);
  });

  it("REFUSES an Elasticsearch-shaped root — no distribution field means not OpenSearch", async () => {
    const client = recordingClient((call) => (call.path === "/" ? ELASTICSEARCH_ROOT : undefined));
    await expect(assertOpenSearchDistribution(client)).rejects.toThrow(/Elasticsearch, most likely/);
  });

  it("refuses a WRONG distribution by name, not by absence", async () => {
    const client = recordingClient((call) => (call.path === "/" ? { version: { distribution: "example" } } : undefined));
    await expect(assertOpenSearchDistribution(client)).rejects.toThrow(/"example"/);
  });
});

describe("OpenSearchMemoryStore.open", () => {
  it("checks the distribution BEFORE creating any index — a refused server keeps zero side effects", async () => {
    const client = recordingClient((call) => (call.path === "/" ? ELASTICSEARCH_ROOT : undefined));
    await expect(OpenSearchMemoryStore.open({ client, indexPrefix: "kit", embedder: null, lexical: null })).rejects.toThrow(
      /opensearch/
    );
    expect(client.calls).toEqual([{ method: "GET", path: "/" }]);
  });

  it("opens against an OpenSearch root, creates both indices, and carries the server version", async () => {
    const client = recordingClient();
    const store = await OpenSearchMemoryStore.open({ client, indexPrefix: "kit", embedder: null, lexical: null });
    expect(store.id).toBe("opensearch");
    expect(store.serverVersion).toBe("2.19.0");
    expect(store.describe().retrievalMode).toBe("exact");
    expect(store.describe().capabilities.vectorSearch).toBe(true);
    const creates = client.calls.filter((call) => call.method === "PUT");
    expect(creates.map((call) => call.path)).toEqual(["/kit_records", "/kit_vectors"]);
    // Exact-only, structurally: no dense_vector mapping exists for a mode this driver does not offer.
    const vectors = creates[1]?.body as { mappings: { properties: Record<string, unknown> } };
    expect(vectors.mappings.properties.vec).toBeUndefined();
  });
});

describe("OpenSearchMemoryStore — delegation is complete", () => {
  it("putExact writes the record VERBATIM through _bulk ndjson (the surface the kit seeds through)", async () => {
    const client = recordingClient();
    const store = await OpenSearchMemoryStore.open({ client, indexPrefix: "kit", embedder: null, lexical: null });
    await store.putExact(RECORD);
    const bulk = client.calls.find((call) => call.path.includes("_bulk"));
    expect(bulk?.path).toBe("/kit_records/_bulk?refresh=true");
    expect(bulk?.contentType).toBe("application/x-ndjson");
    expect(String(bulk?.body)).toContain(JSON.stringify(JSON.stringify(RECORD)));
  });

  it("vectorSearch is served (MemoryVectorSource holds through the wrapper — the CLAMP world depends on it)", async () => {
    const client = recordingClient((call) =>
      call.path === "/kit_vectors/_search"
        ? { hits: { hits: [{ _source: { recordId: "mem_fixed_1", exact: JSON.stringify([1, 0, 0, 0, 0, 0, 0, 0]) } }] } }
        : undefined
    );
    const store = await OpenSearchMemoryStore.open({ client, indexPrefix: "kit", embedder: EMBEDDER, lexical: null });
    const served = await store.vectorSearch({ text: "supplier", recordIds: ["mem_fixed_1"], scopes: ["agent"] });
    expect(served?.matches.map((match) => match.id)).toEqual(["mem_fixed_1"]);
    const search = client.calls.filter((call) => call.path === "/kit_vectors/_search").pop();
    const filter = (search?.body as { query: { bool: { filter: unknown[] } } }).query.bool.filter;
    expect(filter).toEqual([{ term: { embedderId: EMBEDDER.id } }, { terms: { recordId: ["mem_fixed_1"] } }]);
  });

  it("delete clears the record and its vectors in EVERY embedder space", async () => {
    const client = recordingClient();
    const store = await OpenSearchMemoryStore.open({ client, indexPrefix: "kit", embedder: EMBEDDER, lexical: null });
    await store.delete("mem_fixed_1");
    const byQuery = client.calls.find((call) => call.path.includes("_delete_by_query"));
    expect(byQuery?.path).toBe("/kit_vectors/_delete_by_query?refresh=true");
    expect(byQuery?.body).toEqual({ query: { term: { recordId: "mem_fixed_1" } } });
  });
});

describe("createOpenSearchFetchClient — the auth delta", () => {
  it("sends HTTP Basic when credentials are given, and nothing when they are not", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fakeFetch = (async (url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push({ url: String(url), headers: init?.headers ?? {} });
      return new Response(JSON.stringify(OPENSEARCH_ROOT), { status: 200 });
    }) as typeof fetch;

    const authed = createOpenSearchFetchClient({ url: "http://os.example:9200", username: "admin", password: "s3cret!", fetch: fakeFetch });
    await authed.request("GET", "/");
    expect(seen[0]?.url).toBe("http://os.example:9200/");
    expect(seen[0]?.headers.authorization).toBe(`Basic ${Buffer.from("admin:s3cret!").toString("base64")}`);

    const anonymous = createOpenSearchFetchClient({ url: "http://os.example:9200", fetch: fakeFetch });
    await anonymous.request("GET", "/");
    expect(seen[1]?.headers.authorization).toBeUndefined();
    // No `ApiKey` scheme exists on this options type at all — the assertion is the compile-time
    // absence of the field; what CAN be asserted at runtime is that nothing smuggles one in.
    expect(Object.values(seen[1]?.headers ?? {}).some((value) => String(value).startsWith("ApiKey"))).toBe(false);
  });
});
