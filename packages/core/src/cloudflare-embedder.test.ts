import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer } from "../test/embeddings-server.js";
import { cloudflareEmbeddingDimensions, createCloudflareEmbedder } from "./cloudflare-embedder.js";
import * as core from "./index.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/** The Cloudflare Workers AI embedder against a recording server speaking `POST /accounts/<id>/ai/run/<model>`. */

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function cfServer(reply?: (index: number) => { status?: number; json: unknown } | undefined) {
  server = await startEmbeddingsServer((request, index) => {
    const custom = reply?.(index);
    if (custom !== undefined) return custom;
    const text = request.body.text as string[];
    return { json: { result: { shape: [text.length, 4], data: text.map((t) => lengthVector(t, 4)) }, success: true, errors: [], messages: [] } };
  });
  return server;
}

const build = (local: EmbeddingsServer, extra: Partial<Parameters<typeof createCloudflareEmbedder>[0]> = {}) =>
  createCloudflareEmbedder({ apiToken: "cf-token", accountId: "acc123", baseUrl: local.url, dimensions: 4, ...extra });

describe("createCloudflareEmbedder", () => {
  it("posts { text: [...] } to /accounts/<id>/ai/run/<model> with a bearer token", async () => {
    const local = await cfServer();
    const vectors = await build(local).embedBatch(["dog", "puppies"]);
    const [seen] = local.requests;
    expect(seen!.path).toBe("/accounts/acc123/ai/run/@cf/baai/bge-base-en-v1.5");
    expect(seen!.headers.authorization).toBe("Bearer cf-token");
    expect(seen!.body).toEqual({ text: ["dog", "puppies"] });
    expect(vectors).toEqual([lengthVector("dog", 4), lengthVector("puppies", 4)]);
  });

  it("knows bge-base's 768, needs dimensions for any other model, and checks its inputs", () => {
    expect(cloudflareEmbeddingDimensions("@cf/baai/bge-base-en-v1.5")).toBe(768);
    expect(createCloudflareEmbedder({ apiToken: "t", accountId: "a" }).id).toBe("cloudflare-embedder:@cf/baai/bge-base-en-v1.5@768");
    expect(() => createCloudflareEmbedder({ apiToken: "t", accountId: "a", model: "@cf/acme/unknown-embed" })).toThrow(/dimensions/);
    expect(cloudflareEmbeddingDimensions("@cf/baai/bge-large-en-v1.5")).toBe(1024);
    expect(cloudflareEmbeddingDimensions("@cf/baai/bge-small-en-v1.5")).toBe(384);
    expect(() => createCloudflareEmbedder({ apiToken: "", accountId: "a" })).toThrow(/apiToken/);
    expect(() => createCloudflareEmbedder({ apiToken: "t", accountId: " " })).toThrow(/accountId/);
  });

  it("is symmetric: one request serves both sides, and batches at maxBatch", async () => {
    const local = await cfServer();
    const cf = build(local, { maxBatch: 2 });
    await cf.embed("same", "document");
    await cf.embed("same", "query");
    expect(local.requests).toHaveLength(1);
    await cf.embedBatch(["a", "b", "c"]);
    expect(local.requests.slice(1).map((r) => (r.body.text as string[]).length)).toEqual([2, 1]);
  });

  it("degrades on an HTTP error and on success:false with 200, naming Cloudflare's message", async () => {
    const local = await cfServer((i) =>
      i === 0 ? { status: 403, json: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } }
      : i === 1 ? { json: { success: false, errors: [{ code: 7003, message: "No route for that URI" }], result: null } }
      : undefined
    );
    const reasons: string[] = [];
    const cf = build(local, { onFallback: (r) => reasons.push(r) });
    const [a] = await cf.embedMany!(["one"]);
    const [b] = await cf.embedMany!(["two"]);
    expect(a).toEqual({ vector: lexicalFallbackEmbed("one", 4), degraded: true });
    expect(b!.degraded).toBe(true);
    expect(reasons[0]).toMatch(/^cloudflare embed failed: 403 .*Authentication error/);
    expect(reasons[1]).toContain("7003 No route for that URI");
    expect((await cf.embedMany!(["one"]))[0]!.degraded).toBeUndefined();
  });

  it("is exported from the package index", () => {
    expect(core.createCloudflareEmbedder).toBe(createCloudflareEmbedder);
  });
});
