// The agent harness gives each model call a wall-clock limit of 10 minutes (totalTimeoutMs 600,000) when the caller
// passes none (`vertex-maas:` keeps none); OMEGA_MODEL_TOTAL_TIMEOUT_MS sets another, and the caller's own value wins
// over both. A stream that keeps sending a reasoning byte every 5 s resets every idle limit, so only this one ends it.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveModelProvider } from "./provider.js";

const request = { messages: [{ role: "user", content: "go" }] } as never;
const TOKEN_URI = "https://oauth2.test/token";

function serviceAccountFile(): string {
  const file = join(mkdtempSync(join(tmpdir(), "harness-total-deadline-")), "sa.json");
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(file, JSON.stringify({ client_email: "a@b.iam", private_key: privateKey, project_id: "proj-1", token_uri: TOKEN_URI }));
  return file;
}

/** A Chat Completions stream that sends one reasoning byte every 5 s and does not end; counts the model calls it gets. */
function endlessReasoningVendor(): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    if (String(input) === TOKEN_URI) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
    calls += 1;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { reasoning_content: "." } }] })}\n\n`));
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls: () => calls };
}

/** A Chat Completions stream that sends only an SSE comment every 5 s: bytes, but no model output. */
function endlessPingVendor(): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        controller.enqueue(new TextEncoder().encode(": ping\n\n"));
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls: () => calls };
}

interface Outcome { settled: boolean; error: Error | undefined }

/** Reads the provider's stream to its end in the background; `outcome` says whether it has ended and how. */
function readStream(provider: ReturnType<typeof resolveModelProvider>): Outcome {
  const outcome: Outcome = { settled: false, error: undefined };
  void (async () => {
    for await (const _event of provider.stream!(request)) {
      // read to the end
    }
  })().then(
    () => { outcome.settled = true; },
    (caught: unknown) => { outcome.settled = true; outcome.error = caught as Error; }
  );
  return outcome;
}

const RETRY_OFF = { OMEGA_MODEL_RETRY: "off" };

describe("resolveModelProvider gives each model call a default wall-clock limit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a vendor route cuts a stream that sends a reasoning byte every 5 s at 600,000 ms, with the typed timeout", async () => {
    const vendor = endlessReasoningVendor();
    const outcome = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: RETRY_OFF, fetch: vendor.fetch }));
    await vi.advanceTimersByTimeAsync(599_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.error?.name).toBe("TimeoutError");
    expect(outcome.error?.message).toContain("ran for 600000 ms (totalTimeoutMs, the wall-clock limit)");
    expect(vendor.calls()).toBe(1);
  });

  it("an explicit totalTimeoutMs wins over the default", async () => {
    const vendor = endlessReasoningVendor();
    const outcome = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: RETRY_OFF, fetch: vendor.fetch, totalTimeoutMs: 900_000 }));
    await vi.advanceTimersByTimeAsync(601_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(outcome.error?.message).toContain("ran for 900000 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("OMEGA_MODEL_TOTAL_TIMEOUT_MS sets the limit when the caller passes none, and the caller's value wins over it", async () => {
    const fromEnv = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: { ...RETRY_OFF, OMEGA_MODEL_TOTAL_TIMEOUT_MS: "120000" }, fetch: endlessReasoningVendor().fetch }));
    const explicit = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: { ...RETRY_OFF, OMEGA_MODEL_TOTAL_TIMEOUT_MS: "120000" }, fetch: endlessReasoningVendor().fetch, totalTimeoutMs: 240_000 }));
    await vi.advanceTimersByTimeAsync(121_000);
    expect(fromEnv.error?.message).toContain("ran for 120000 ms (totalTimeoutMs");
    expect(explicit.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(explicit.error?.message).toContain("ran for 240000 ms (totalTimeoutMs");
  });

  it("totalTimeoutMs 0 turns the limit off", async () => {
    const outcome = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: RETRY_OFF, fetch: endlessReasoningVendor().fetch, totalTimeoutMs: 0 }));
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(outcome.settled).toBe(false);
  });

  it("the vertex-maas route takes OMEGA_MODEL_TOTAL_TIMEOUT_MS, and keeps no default of its own", async () => {
    vi.useRealTimers();
    const credentials = serviceAccountFile();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const fromEnv = readStream(resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { ...RETRY_OFF, OMEGA_VERTEX_CREDS: credentials, OMEGA_MODEL_TOTAL_TIMEOUT_MS: "120000" }, fetch: endlessReasoningVendor().fetch }));
    const unset = readStream(resolveModelProvider("vertex-maas:zai-org/glm-5-maas", { env: { ...RETRY_OFF, OMEGA_VERTEX_CREDS: credentials }, fetch: endlessReasoningVendor().fetch }));
    await vi.advanceTimersByTimeAsync(121_000);
    expect(fromEnv.error?.name).toBe("TimeoutError");
    expect(fromEnv.error?.message).toContain("ran for 120000 ms (totalTimeoutMs, the wall-clock limit)");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(unset.settled).toBe(false);
  });

  it("with the default retry, a call cut after reasoning alone is sent once more and then fails with the typed timeout", async () => {
    const vendor = endlessReasoningVendor();
    const outcome = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: {}, fetch: vendor.fetch }));
    await vi.advanceTimersByTimeAsync(601_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(700_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.error?.name).toBe("TimeoutError");
    expect(vendor.calls()).toBe(2);
  });

  it("with the default retry, a call cut with no model output is not sent again", async () => {
    const vendor = endlessPingVendor();
    const outcome = readStream(resolveModelProvider("groq:m", { apiKey: "k", env: {}, fetch: vendor.fetch }));
    await vi.advanceTimersByTimeAsync(601_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.error?.name).toBe("TimeoutError");
    expect(outcome.error?.message).toContain("(totalTimeoutMs, the wall-clock limit)");
    expect(vendor.calls()).toBe(1);
  });
});
