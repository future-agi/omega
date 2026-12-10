// R1-core-models-b (R1-core-models-verify MEDIUM-1, the harness half of F-L04-02 step 3): resolveModelProvider takes
// timeoutMs (the idle limit) and totalTimeoutMs (the wall clock) and gives them to the provider of every route:
// `vertex:`, `vertex-maas:` (which hard-coded timeoutMs 0) and the vendor routes of createProviderFromModel. The
// `vertex:` totalTimeoutMs case is the verify's LOW-1 (R1-core-models-b-verify, mutant V11 survived without it).
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { markTestFetch } from "@omega/core/testing";
import { resolveModelProvider } from "./provider.js";

const request = { messages: [{ role: "user", content: "go" }] } as never;
const TOKEN_URI = "https://oauth2.test/token";

function serviceAccountFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), "harness-deadlines-")), "sa.json");
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: privateKey, project_id: "proj-1", token_uri: TOKEN_URI }));
  return file;
}

/** A vendor that answers the token exchange and then, for model calls, sends nothing until the call is aborted. */
function silentVendor(): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === TOKEN_URI) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
  }) as typeof fetch;
}

/** A Chat Completions stream that keeps sending a chunk every 50 ms for 2 s. */
function tricklingVendor(): typeof fetch {
  return (async (input: string | URL | Request) => {
    if (String(input) === TOKEN_URI) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        sent += 1;
        if (sent > 40) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { content: "x" } }] })}\n\n`));
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}

async function failure(work: Promise<unknown>): Promise<{ error: Error | undefined; ms: number }> {
  const started = Date.now();
  const error = await work.then(() => undefined, (caught: unknown) => caught as Error);
  return { error, ms: Date.now() - started };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _event of stream) {
    // read to the end
  }
}

describe("resolveModelProvider takes timeoutMs and totalTimeoutMs", () => {
  const loadedFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = loadedFetch;
  });

  it("a vendor route (groq:): timeoutMs 100 fails a silent call at its idle limit", async () => {
    const provider = resolveModelProvider("groq:m", { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" }, fetch: silentVendor(), timeoutMs: 100 });
    const { error, ms } = await failure(provider.generate(request));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toContain("received nothing for 100 ms (timeoutMs, the idle limit)");
    expect(ms).toBeLessThan(2_000);
  });

  it("a vendor route (groq:): totalTimeoutMs 200 ends a stream that is still arriving", async () => {
    const provider = resolveModelProvider("groq:m", { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" }, fetch: tricklingVendor(), totalTimeoutMs: 200 });
    const { error } = await failure(drain(provider.stream!(request)));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toContain("ran for 200 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("vertex-maas: timeoutMs reaches its provider, which had a hard-coded timeoutMs of 0", async () => {
    const env = { OMEGA_VERTEX_CREDS: serviceAccountFile(), OMEGA_MODEL_RETRY: "off" };
    const provider = resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env, fetch: silentVendor(), timeoutMs: 100 });
    const { error, ms } = await failure(provider.generate(request));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toContain("received nothing for 100 ms");
    expect(ms).toBeLessThan(2_000);
    const total = resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env, fetch: tricklingVendor(), totalTimeoutMs: 200 });
    expect((await failure(drain(total.stream!(request)))).error?.message).toContain("ran for 200 ms");
  });

  it("vertex: timeoutMs reaches the Gemini provider (a marked stand-in plays Vertex and its token endpoint)", async () => {
    globalThis.fetch = markTestFetch(silentVendor());
    const env = { OMEGA_VERTEX_CREDS: serviceAccountFile(), OMEGA_MODEL_RETRY: "off" };
    const provider = resolveModelProvider("vertex:gemini-3.5-flash", { env, timeoutMs: 100 });
    const { error, ms } = await failure(provider.generate(request));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toContain("received nothing for 100 ms");
    expect(ms).toBeLessThan(2_000);
  });

  it("vertex: totalTimeoutMs 200 ends a Gemini stream that is still arriving (a marked stand-in plays Vertex)", async () => {
    globalThis.fetch = markTestFetch(tricklingGemini());
    const env = { OMEGA_VERTEX_CREDS: serviceAccountFile(), OMEGA_MODEL_RETRY: "off" };
    const provider = resolveModelProvider("vertex:gemini-3.5-flash", { env, totalTimeoutMs: 200 });
    const { error, ms } = await failure(drain(provider.stream!(request)));
    expect(error?.name).toBe("TimeoutError");
    expect(error?.message).toContain("ran for 200 ms (totalTimeoutMs, the wall-clock limit)");
    expect(ms).toBeLessThan(1_500);
  });
});

/** A Vertex Gemini `streamGenerateContent` SSE stream that keeps sending a chunk every 50 ms for 2 s. */
function tricklingGemini(): typeof fetch {
  return (async (input: string | URL | Request) => {
    if (String(input) === TOKEN_URI) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
    let sent = 0;
    const chunk = (finishReason?: string) =>
      new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, ...(finishReason !== undefined ? { finishReason } : {}) }] })}\n\n`);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        sent += 1;
        if (sent > 40) {
          controller.enqueue(chunk("STOP"));
          controller.close();
          return;
        }
        controller.enqueue(chunk());
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}
