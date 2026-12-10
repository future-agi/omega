// A draining revision refuses new work with 503 server_closing + Retry-After: 0 and closes the connection; the client's next
// request is a new connection, which the agent server's front routes to the replacement. A pooled keep-alive connection opened before the
// cutover still reaches the old revision, so the client retries that refusal up to three times (each one closes the
// connection it came on), never a fourth. Synthetic transports only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, StudioClientError } from "./client.js";
import { createStudioFetch, type StudioFetch } from "./fetch.js";

const TOKEN = "studio_fetch_synthetic_unit_token_00000000";
const BASE_URL = "http://127.0.0.1:4191";
const closing = (retryAfter = "0", code = "server_closing") => new Response(JSON.stringify({ error: { code, message: "This agent server is shutting down." } }),
  { status: 503, headers: { "content-type": "application/json", "retry-after": retryAfter, connection: "close" } });
const ok = () => new Response("{\"id\":\"run-1\"}", { status: 202, headers: { "content-type": "application/json" } });

afterEach(() => { vi.unstubAllGlobals(); });

describe("Studio fetch retry of a closing revision", () => {
  it("a 503 server_closing with Retry-After: 0 is retried up to three times for any request whose body can be sent again: the front refused it before reading or forwarding anything", async () => {
    // A GET is replayable: one retry, and the second answer is returned.
    const get = vi.fn<StudioFetch>().mockResolvedValueOnce(closing()).mockResolvedValueOnce(new Response("{}"));
    vi.stubGlobal("fetch", get);
    const client = new StudioClient({ baseUrl: BASE_URL, token: TOKEN });
    await expect(client.send("GET", "/studio/v1/info")).resolves.toEqual({});
    expect(get).toHaveBeenCalledTimes(2);

    // A POST with an Idempotency-Key is replayable too, and its key is sent again; four refusals in a row make the fourth the answer.
    const keyed = vi.fn<StudioFetch>().mockResolvedValueOnce(closing()).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", keyed);
    await expect(client.send("POST", "/studio/v1/runs", {}, { "idempotency-key": "k-1" })).resolves.toEqual({ id: "run-1" });
    expect(keyed).toHaveBeenCalledTimes(2);
    expect(new Headers(keyed.mock.calls[1]?.[1]?.headers).get("idempotency-key")).toBe("k-1");
    const twice = vi.fn<StudioFetch>().mockImplementation(async () => closing());
    vi.stubGlobal("fetch", twice);
    await expect(client.send("POST", "/studio/v1/runs", {}, { "idempotency-key": "k-2" })).rejects.toMatchObject({ status: 503, code: "server_closing" });
    expect(twice).toHaveBeenCalledTimes(4);
    // Two pooled connections to the old revision, then a new one: the third attempt starts the run.
    const pooled = vi.fn<StudioFetch>().mockResolvedValueOnce(closing()).mockResolvedValueOnce(closing()).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", pooled);
    await expect(client.send("POST", "/studio/v1/runs", {})).resolves.toEqual({ id: "run-1" });
    expect(pooled).toHaveBeenCalledTimes(3);

    // A run start without a key is replayed once too: that refusal (the agent server's front is the only sender of Retry-After: 0) comes
    // before the front reads the body, takes a ticket or forwards anything, so nothing was started.
    const plain = vi.fn<StudioFetch>().mockResolvedValueOnce(closing()).mockResolvedValueOnce(ok());
    vi.stubGlobal("fetch", plain);
    await expect(client.send("POST", "/studio/v1/runs", {})).resolves.toEqual({ id: "run-1" });
    expect(plain).toHaveBeenCalledTimes(2);
    // Still bounded: the fourth refusal is the answer.
    const again = vi.fn<StudioFetch>().mockImplementation(async () => closing());
    vi.stubGlobal("fetch", again);
    const error = await client.send("POST", "/studio/v1/runs", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioClientError);
    expect(error).toMatchObject({ status: 503, code: "server_closing" });
    expect(again).toHaveBeenCalledTimes(4);
  });

  it("after a closing refusal, a stale pooled socket on a read's retry is retried within the same bound; a write's socket error is never retried, so a run start reaches the server at most once", async () => {
    const socketError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    // A read: a refusal, then the retry meets a socket the old revision just closed, then a new connection answers.
    const read = vi.fn<StudioFetch>().mockResolvedValueOnce(closing()).mockRejectedValueOnce(socketError()).mockResolvedValueOnce(new Response("{}"));
    await expect(createStudioFetch(TOKEN, read)(`${BASE_URL}/studio/v1/info`, { method: "GET" }).then((r) => r.status)).resolves.toBe(200);
    expect(read).toHaveBeenCalledTimes(3);
    // A run start: a socket error after a refusal may come after the request was written, so it is the answer and nothing is sent again.
    const start = vi.fn<StudioFetch>().mockResolvedValueOnce(closing()).mockRejectedValueOnce(socketError()).mockResolvedValueOnce(ok());
    await expect(createStudioFetch(TOKEN, start)(`${BASE_URL}/studio/v1/runs`, { method: "POST", body: "{}" })).rejects.toThrow(/fetch failed/);
    expect(start).toHaveBeenCalledTimes(2);
    // No refusal first: a POST's socket error is the answer (nothing says the server refused it before reading).
    const first = vi.fn<StudioFetch>().mockRejectedValueOnce(socketError()).mockResolvedValueOnce(ok());
    await expect(createStudioFetch(TOKEN, first)(`${BASE_URL}/studio/v1/runs`, { method: "POST", body: "{}" })).rejects.toThrow(/fetch failed/);
    expect(first).toHaveBeenCalledOnce();
  });

  it("(guard) a request whose body is a stream is never replayed (it cannot be sent again)", async () => {
    const base = vi.fn<StudioFetch>().mockImplementation(async () => closing());
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } });
    const response = await createStudioFetch(TOKEN, base)(`${BASE_URL}/studio/v1/runs`, { method: "POST", body, duplex: "half" } as RequestInit);
    expect(response.status).toBe(503);
    expect(base).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "a Retry-After above zero", response: () => closing("5") },
    { label: "another 503 code", response: () => closing("0", "revision_switching") },
    { label: "a 503 that is not JSON", response: () => new Response("busy", { status: 503, headers: { "retry-after": "0" } }) }
  ])("(guard) GET does not retry $label", async ({ response }) => {
    const base = vi.fn<StudioFetch>().mockImplementation(async () => response());
    await expect(createStudioFetch(TOKEN, base)(`${BASE_URL}/studio/v1/info`, { method: "GET" }).then((r) => r.status)).resolves.toBe(503);
    expect(base).toHaveBeenCalledOnce();
  });

  it("the retried response body is still readable by the caller when it is the last refusal", async () => {
    const base = vi.fn<StudioFetch>().mockImplementation(async () => closing());
    const response = await createStudioFetch(TOKEN, base)(`${BASE_URL}/studio/v1/info`);
    expect(base).toHaveBeenCalledTimes(4);
    expect(await response.json()).toMatchObject({ error: { code: "server_closing" } });
  });
});
