import { afterEach, describe, expect, it } from "vitest";
import { inspect } from "node:util";

import { createVertexVectorSearchFetchTransport } from "./memory-vertex-vector-search-client.js";
import { createOmegaGoogleSpeechProvider } from "./speech-google.js";
import type { ModelRequest } from "./types.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import type { ServiceAccount } from "./vertex-auth.js";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { resetSentBearerTokensForTests } from "./vertex-token-guard.js";
import { createVertexTtsProvider } from "./vertex-tts.js";

// Every Vertex consumer that takes a tokenSource keeps the token out of the error it raises: a rejecting token
// function is masked in place, and a value a header cannot carry is refused before any request.
// Synthetic values only: no request leaves the process.

const TOKEN = "ya29.SYNTHETIC-consumer-token-0123456789abcdefABCDEF";
const BROKEN_HEAD = "ya29.SYNTHETIC-first-half-0123456789";
const BROKEN_TAIL = "second-half-abcdefABCDEF9876543210";
const UNUSED_ACCOUNT = { client_email: "unused@example.test", private_key: "unused", token_uri: "https://oauth2.test/token" } as ServiceAccount;
const REQUEST: ModelRequest = { messages: [{ role: "user", content: "hi" }] } as ModelRequest;

/** A fetch that records each call before reading its headers, and answers 400. */
function recordingFetch() {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: { url: string; authorization: string | null } = { url: String(input), authorization: null };
    calls.push(call);
    call.authorization = new Headers(init?.headers).get("authorization");
    return new Response(JSON.stringify({ error: { code: 400, message: "synthetic refusal" } }), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

/** Everything Node prints for an error that ends the process: its stack, own fields and causes. */
function crashText(error: unknown): string {
  return `${inspect(error, { depth: 8 })}\n${error instanceof Error ? String(error.stack) : String(error)}`;
}

/** A rejection shaped like `execFile`'s when a token command prints the token and exits 1. */
function printedTokenRejection(): Error {
  return Object.assign(new Error("Command failed: gcloud auth application-default print-access-token\nreauth needed"), {
    code: 1,
    stdout: `${TOKEN}\n`,
    stderr: "reauth needed\n"
  });
}

type Consumer = (tokenSource: () => Promise<string>, fetchImpl: typeof fetch) => Promise<unknown>;
const CONSUMERS: [string, Consumer][] = [
  ["createVertexAnthropicProvider", (tokenSource, fetchImpl) =>
    createVertexAnthropicProvider({ tokenSource, project: "p", location: "global", model: "claude-haiku-4-5", fetch: fetchImpl }).generate(REQUEST)],
  ["createOmegaGoogleSpeechProvider", (tokenSource, fetchImpl) =>
    createOmegaGoogleSpeechProvider({ tokenSource, project: "p", fetch: fetchImpl }).synthesize({ text: "a" })],
  ["createVertexVectorSearchFetchTransport", (tokenSource, fetchImpl) =>
    createVertexVectorSearchFetchTransport({ tokenSource, fetch: fetchImpl }).request("GET", "https://vector.test/v1/indexes/i")],
  ["createVertexImagenProvider", (tokenSource, fetchImpl) =>
    createVertexImagenProvider({ tokenSource, serviceAccount: UNUSED_ACCOUNT, project: "p", location: "us-central1", model: "imagen-4.0-generate-001", fetch: fetchImpl }).generateImages("a")],
  ["createVertexTtsProvider", (tokenSource, fetchImpl) =>
    createVertexTtsProvider({ tokenSource, serviceAccount: UNUSED_ACCOUNT, project: "p", location: "us-central1", fetch: fetchImpl }).generateAudio("a")]
];

async function failure(call: Promise<unknown>): Promise<unknown> {
  return call.then(() => { throw new Error("the call was expected to fail"); }, (error: unknown) => error);
}

afterEach(() => resetSentBearerTokensForTests());

describe.each(CONSUMERS)("%s with a tokenSource", (_name, consumer) => {
  it("a rejecting tokenSource's printed token is masked in the thrown error", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const error = await failure(consumer(async () => { throw printedTokenRejection(); }, fetchImpl));
    expect(error).toBeInstanceOf(Error);
    expect(crashText(error)).not.toContain(TOKEN);
    expect(crashText(error)).toContain("reauth needed");
    expect(calls).toEqual([]);
  });

  it("a token with a line break is refused before any fetch", async () => {
    const { calls, fetchImpl } = recordingFetch();
    const error = await failure(consumer(async () => `${BROKEN_HEAD}\n${BROKEN_TAIL}`, fetchImpl));
    expect(error).toBeInstanceOf(Error);
    expect(calls).toEqual([]);
    expect((error as Error).message).toContain("line break");
    expect(crashText(error)).not.toContain(BROKEN_HEAD);
    expect(crashText(error)).not.toContain(BROKEN_TAIL);
  });

  it("a valid token is sent as the bearer as given", async () => {
    const { calls, fetchImpl } = recordingFetch();
    await failure(consumer(async () => TOKEN, fetchImpl));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });
});
