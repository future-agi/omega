import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";

import { createVertexVectorSearchFetchTransport } from "./memory-vertex-vector-search-client.js";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";
import type { ModelRequest } from "./types.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import type { ServiceAccount } from "./vertex-auth.js";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { resetSentBearerTokensForTests } from "./vertex-token-guard.js";
import { createVertexTtsProvider } from "./vertex-tts.js";

// With no tokenSource, each Vertex consumer mints its token from the service-account key, and that token goes through
// the same guard: a value the token endpoint returns that a header cannot carry is refused before any request to
// Vertex AI, with the message for the service-account origin. Synthetic key and values only.

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});
const TOKEN_URI = "https://oauth2.test/token";
const ACCOUNT: ServiceAccount = { client_email: "guard@proj-test.iam.gserviceaccount.com", private_key: privateKey, token_uri: TOKEN_URI };
const SPACED_HEAD = "ya29.SYNTHETIC-minted-first-0123456789";
const SPACED_TAIL = "minted-second-abcdefABCDEF9876543210";
const REQUEST: ModelRequest = { messages: [{ role: "user", content: "hi" }] } as ModelRequest;

/** A token endpoint that mints a token with a space inside it, and a Vertex endpoint that answers 400. */
function mintingFetch() {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url === TOKEN_URI) return Response.json({ access_token: `${SPACED_HEAD} ${SPACED_TAIL}`, expires_in: 3600 });
    return new Response(JSON.stringify({ error: { code: 400, message: "synthetic refusal" } }), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { urls, fetchImpl };
}

type Consumer = (fetchImpl: typeof fetch) => Promise<unknown>;
const CONSUMERS: [string, Consumer][] = [
  ["createVertexAnthropicProvider", (fetchImpl) =>
    createVertexAnthropicProvider({ serviceAccount: ACCOUNT, project: "p", location: "global", model: "claude-haiku-4-5", fetch: fetchImpl }).generate(REQUEST)],
  ["createOmegaGoogleSpeechProvider", (fetchImpl) =>
    createOmegaGoogleSpeechProvider({ serviceAccount: ACCOUNT, project: "p", fetch: fetchImpl }).synthesize({ text: "a" })],
  ["createVertexVectorSearchFetchTransport", (fetchImpl) =>
    createVertexVectorSearchFetchTransport({ serviceAccount: ACCOUNT, fetch: fetchImpl }).request("GET", "https://vector.test/v1/indexes/i")],
  ["createVertexImagenProvider", (fetchImpl) =>
    createVertexImagenProvider({ serviceAccount: ACCOUNT, project: "p", location: "us-central1", model: "imagen-4.0-generate-001", fetch: fetchImpl }).generateImages("a")],
  ["createVertexTtsProvider", (fetchImpl) =>
    createVertexTtsProvider({ serviceAccount: ACCOUNT, project: "p", location: "us-central1", fetch: fetchImpl }).generateAudio("a")]
];

afterEach(() => resetSentBearerTokensForTests());

describe.each(CONSUMERS)("%s with a service-account key", (_name, consumer) => {
  it("a minted token a header cannot carry is refused before any Vertex request, naming the token endpoint", async () => {
    const { urls, fetchImpl } = mintingFetch();
    const error = await consumer(fetchImpl).then(() => { throw new Error("the call was expected to fail"); }, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(urls).toEqual([TOKEN_URI]);
    expect((error as Error).message).toContain("Google's token endpoint returned a value with a space or tab in it");
    expect((error as Error).message).not.toContain(SPACED_HEAD);
    expect((error as Error).message).not.toContain(SPACED_TAIL);
  });
});
