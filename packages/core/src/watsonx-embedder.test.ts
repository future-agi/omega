import { afterEach, describe, expect, it } from "vitest";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer } from "../test/embeddings-server.js";
import * as core from "./index.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";
import { createWatsonxEmbedder, watsonxEmbeddingDimensions, type WatsonxEmbedderOptions } from "./watsonx-embedder.js";

/**
 * The watsonx.ai embedder against one recording server that plays both IBM Cloud IAM
 * (`POST /identity/token`) and watsonx.ai (`POST /ml/v1/text/embeddings?version=...`).
 */

let server: EmbeddingsServer | undefined;
let tokens = 0;
afterEach(async () => {
  await server?.close();
  server = undefined;
  tokens = 0;
});

async function ibmServer(embeddingStatus?: (call: number) => number | undefined) {
  let calls = 0;
  server = await startEmbeddingsServer((request) => {
    if (request.path === "/identity/token") {
      tokens += 1;
      return { json: { access_token: `iam-token-${tokens}`, expires_in: 3600 } };
    }
    const status = embeddingStatus?.(calls++);
    if (status !== undefined) return { status, json: { errors: [{ code: "token_quota_reached", message: "Token expired" }] } };
    const inputs = request.body.inputs as string[];
    return { json: { model_id: request.body.model_id, results: inputs.map((t) => ({ embedding: lengthVector(t, 4) })) } };
  });
  return server;
}

const build = (local: EmbeddingsServer, extra: Partial<WatsonxEmbedderOptions> = {}) =>
  createWatsonxEmbedder({
    apiKey: "ibm-key",
    projectId: "proj-1",
    baseUrl: local.url,
    iamTokenUrl: `${local.url}/identity/token`,
    dimensions: 4,
    ...extra
  });

describe("createWatsonxEmbedder", () => {
  it("exchanges the key for an IAM token and posts model_id, inputs and project_id with a version", async () => {
    const local = await ibmServer();
    const vectors = await build(local).embedBatch(["dog", "puppies"]);
    const [iam, call] = local.requests;
    expect(iam!.rawBody).toContain("grant_type=urn%3Aibm%3Aparams%3Aoauth%3Agrant-type%3Aapikey");
    expect(iam!.rawBody).toContain("apikey=ibm-key");
    expect(call!.path).toBe("/ml/v1/text/embeddings?version=2024-05-02");
    expect(call!.headers.authorization).toBe("Bearer iam-token-1");
    expect(call!.body).toEqual({ model_id: "ibm/granite-embedding-278m-multilingual", inputs: ["dog", "puppies"], project_id: "proj-1" });
    expect(vectors).toEqual([lengthVector("dog", 4), lengthVector("puppies", 4)]);
  });

  it("sends space_id, truncate_input_tokens and a chosen version when asked", async () => {
    const local = await ibmServer();
    await build(local, { projectId: undefined, spaceId: "space-9", truncateInputTokens: 128, apiVersion: "2024-03-14" }).embed("x");
    const call = local.requests[1]!;
    expect(call.path).toBe("/ml/v1/text/embeddings?version=2024-03-14");
    expect(call.body).toMatchObject({ space_id: "space-9", parameters: { truncate_input_tokens: 128 } });
    expect(call.body).not.toHaveProperty("project_id");
  });

  it("mints a token once for many calls, and a fresh one after a 401", async () => {
    const local = await ibmServer((call) => (call === 1 ? 401 : undefined));
    const watsonx = build(local);
    await watsonx.embed("a");
    await watsonx.embed("b");
    const embedCalls = local.requests.filter((r) => r.path.startsWith("/ml/"));
    expect(embedCalls.map((r) => r.headers.authorization)).toEqual(["Bearer iam-token-1", "Bearer iam-token-1", "Bearer iam-token-2"]);
    expect(tokens).toBe(2);
  });

  it("knows the model lengths, and rejects missing scope, key or an unknown model", () => {
    expect(watsonxEmbeddingDimensions("ibm/slate-30m-english-rtrvr-v2")).toBe(384);
    expect(createWatsonxEmbedder({ apiKey: "k", projectId: "p" }).id).toBe("watsonx-embedder:ibm/granite-embedding-278m-multilingual@768");
    expect(() => createWatsonxEmbedder({ apiKey: "k" })).toThrow(/projectId or spaceId/);
    expect(() => createWatsonxEmbedder({ apiKey: " ", projectId: "p" })).toThrow(/apiKey/);
    expect(() => createWatsonxEmbedder({ apiKey: "k", projectId: "p", model: "acme/unknown-embedder" })).toThrow(/dimensions/);
  });

  it("splits at maxBatch (100 by default) and degrades a failed call with the vendor's message", async () => {
    const local = await ibmServer((call) => (call === 1 ? 500 : undefined));
    const reasons: string[] = [];
    const watsonx = build(local, { onFallback: (r) => reasons.push(r) });
    const texts = Array.from({ length: 101 }, (_, i) => `t${i}`);
    const records = await watsonx.embedMany!(texts);
    const sizes = local.requests.filter((r) => r.path.startsWith("/ml/")).map((r) => (r.body.inputs as string[]).length);
    expect(sizes).toEqual([100, 1]);
    expect(records[0]!.degraded).toBeUndefined();
    expect(records[100]).toEqual({ vector: lexicalFallbackEmbed("t100", 4), degraded: true });
    expect(reasons[0]).toMatch(/^watsonx embed failed: 500 /);
  });

  it("is exported from the package index", () => {
    expect(core.createWatsonxEmbedder).toBe(createWatsonxEmbedder);
  });
});
