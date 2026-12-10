import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { verifyAwsSigV4 } from "../test/bedrock-converse-fake.js";
import { lengthVector, startEmbeddingsServer, type EmbeddingsServer, type RecordedEmbeddingsRequest } from "../test/embeddings-server.js";
import {
  BEDROCK_EMBEDDING_DEFAULT_MODEL,
  bedrockEmbeddingDimensions,
  createBedrockEmbedder,
  type BedrockEmbedderOptions
} from "./bedrock-embedder.js";
import * as core from "./index.js";
import { lexicalFallbackEmbed } from "./vertex-embedder.js";

/**
 * The Bedrock embedder against a recording stand-in for the Bedrock runtime on 127.0.0.1: Titan Text
 * Embeddings through InvokeModel, one text per request. SigV4 signatures are checked by the test
 * suite's own verifier, which shares no code with the signer.
 */

const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const ENV = { AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId, AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey, AWS_REGION: "us-east-1" };
const noFiles = async () => undefined;

let server: EmbeddingsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A Titan-shaped endpoint: `{ embedding: [length, 1, 0, …] }` at `dims`, or `status` for the requests it names. */
async function titanServer(options: { dims?: number; status?: (index: number) => number | undefined } = {}) {
  const dims = options.dims ?? 1024;
  server = await startEmbeddingsServer((request, index) => {
    const status = options.status?.(index);
    if (status !== undefined) return { status, json: { message: "User is not authorized to perform: bedrock:InvokeModel" } };
    const text = String(request.body.inputText);
    return { json: { embedding: lengthVector(text, dims), inputTextTokenCount: 2 } };
  });
  return server;
}

function embedder(local: EmbeddingsServer, overrides: Partial<BedrockEmbedderOptions> = {}) {
  return createBedrockEmbedder({ endpoint: local.url, env: ENV, readFile: noFiles, ...overrides });
}

function signature(local: EmbeddingsServer, request: RecordedEmbeddingsRequest) {
  return verifyAwsSigV4(
    {
      method: request.method,
      url: `${local.url}${request.path}`,
      headers: Object.entries(request.headers).map(([name, value]) => [name, value ?? ""] as const),
      body: request.rawBody
    },
    { credentials: CREDENTIALS, region: "us-east-1", service: "bedrock" }
  );
}

describe("createBedrockEmbedder", () => {
  it("invokes Titan Text Embeddings V2 once per text, signed with SigV4 from the access-key variables", async () => {
    const local = await titanServer();
    const titan = embedder(local);
    expect(titan.id).toBe("bedrock-embedder:amazon.titan-embed-text-v2:0@1024");
    const vectors = await titan.embedBatch(["dog", "puppies", "dog"], "document");
    expect(local.requests).toHaveLength(2);
    for (const request of local.requests) {
      expect(request.method).toBe("POST");
      expect(request.path).toBe("/model/amazon.titan-embed-text-v2%3A0/invoke");
      expect(signature(local, request)).toMatchObject({ ok: true });
    }
    expect(local.requests.map((request) => request.body)).toEqual([{ inputText: "dog" }, { inputText: "puppies" }]);
    expect(vectors).toEqual([lengthVector("dog", 1024), lengthVector("puppies", 1024), lengthVector("dog", 1024)]);
  });

  it("sends a Bedrock API key as a bearer token instead of signing", async () => {
    const local = await titanServer();
    await embedder(local, { env: { AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key", AWS_REGION: "us-west-2" } }).embed("x");
    await embedder(local, { apiKey: "option-key", env: { AWS_REGION: "us-west-2" } }).embed("y");
    expect(local.requests.map((request) => request.headers.authorization)).toEqual(["Bearer bedrock-api-key", "Bearer option-key"]);
  });

  it("sends dimensions to a V2 model to shorten its vectors, and nothing extra to V1", async () => {
    const short = await titanServer({ dims: 256 });
    const titan = embedder(short, { dimensions: 256 });
    expect(titan.id).toBe("bedrock-embedder:amazon.titan-embed-text-v2:0@256");
    await titan.embed("x");
    expect(short.requests[0]!.body).toEqual({ inputText: "x", dimensions: 256 });
    await short.close();
    const v1 = await titanServer({ dims: 1536 });
    const legacy = embedder(v1, { model: "amazon.titan-embed-text-v1" });
    expect(legacy.dimensions).toBe(1536);
    await legacy.embed("y");
    expect(v1.requests[0]!.path).toBe("/model/amazon.titan-embed-text-v1/invoke");
    expect(v1.requests[0]!.body).toEqual({ inputText: "y" });
  });

  it("knows the Titan text models' lengths, and needs dimensions for any other model", () => {
    expect(bedrockEmbeddingDimensions(BEDROCK_EMBEDDING_DEFAULT_MODEL)).toBe(1024);
    expect(bedrockEmbeddingDimensions("amazon.titan-embed-text-v1")).toBe(1536);
    expect(() => createBedrockEmbedder({ model: "some.other-model" })).toThrow(/dimensions/);
  });

  it("sends at most maxBatch requests at once", async () => {
    server = await startEmbeddingsServer((request) => ({ json: { embedding: lengthVector(String(request.body.inputText), 1024) } }));
    // Count the requests open at once through the fetch the embedder calls.
    let open = 0;
    let peak = 0;
    const counting: typeof fetch = async (input, init) => {
      open += 1;
      peak = Math.max(peak, open);
      try {
        return await fetch(input, init);
      } finally {
        open -= 1;
      }
    };
    await embedder(server, { maxBatch: 2, fetch: counting }).embedBatch(["a", "b", "c", "d", "e"]);
    expect(server.requests).toHaveLength(5);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("degrades to lexical vectors when the region or the credentials are missing, and says which", async () => {
    const local = await titanServer();
    const reasons: string[] = [];
    const noRegion = embedder(local, { env: { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" }, onFallback: (reason) => reasons.push(reason) });
    const [first] = await noRegion.embedMany!(["refund policy"]);
    expect(first).toEqual({ vector: lexicalFallbackEmbed("refund policy", 1024), degraded: true });
    expect(reasons[0]).toMatch(/AWS_REGION/);
    const noKeys = embedder(local, { env: { AWS_REGION: "us-east-1" }, onFallback: (reason) => reasons.push(reason) });
    expect((await noKeys.embedMany!(["refund policy"]))[0]?.degraded).toBe(true);
    expect(reasons[1]).toMatch(/AWS_BEARER_TOKEN_BEDROCK/);
    expect(local.requests).toHaveLength(0);
  });

  it("degrades a refused request, says why, and asks again on the next call", async () => {
    const local = await titanServer({ status: (index) => (index === 0 ? 403 : undefined) });
    const reasons: string[] = [];
    const titan = embedder(local, { onFallback: (reason) => reasons.push(reason) });
    expect((await titan.embedMany!(["refund policy"]))[0]?.degraded).toBe(true);
    expect(reasons[0]).toMatch(/^bedrock embed failed: 403 .*not authorized/);
    expect(await titan.embedMany!(["refund policy"])).toEqual([{ vector: lengthVector("refund policy", 1024) }]);
  });

  it("reads the credentials again after a 401 or 403, and keeps them after any other answer", async () => {
    for (const refused of [401, 403]) {
      const local = await titanServer({ status: (index) => (index === 0 ? refused : index === 2 ? 500 : undefined) });
      // The key is rotated in the environment after it is first read.
      const env: Record<string, string> = { AWS_BEARER_TOKEN_BEDROCK: "revoked-key", AWS_REGION: "us-east-1" };
      const titan = embedder(local, { env });
      expect((await titan.embedMany!(["a"]))[0]?.degraded).toBe(true);
      env.AWS_BEARER_TOKEN_BEDROCK = "rotated-key";
      expect((await titan.embedMany!(["b"]))[0]?.degraded).toBeUndefined();
      // A server error is not about the key, so the next request reads nothing new.
      expect((await titan.embedMany!(["c"]))[0]?.degraded).toBe(true);
      env.AWS_BEARER_TOKEN_BEDROCK = "unread-key";
      await titan.embedMany!(["d"]);
      expect(local.requests.map((request) => request.headers.authorization), `after ${refused}`).toEqual([
        "Bearer revoked-key",
        "Bearer rotated-key",
        "Bearer rotated-key",
        "Bearer rotated-key"
      ]);
      await local.close();
    }
  });

  it("keeps keys out of the embedder object, and is exported from the package index", () => {
    const titan = createBedrockEmbedder({ apiKey: "bedrock-secret-key", credentials: undefined, region: "us-east-1" });
    expect(JSON.stringify(titan)).not.toContain("bedrock-secret-key");
    expect(inspect(titan, { depth: 5 })).not.toContain("bedrock-secret-key");
    expect(() => createBedrockEmbedder({ apiKey: "k", credentials: CREDENTIALS })).toThrow(/either/);
    expect(core.createBedrockEmbedder).toBe(createBedrockEmbedder);
  });
});
