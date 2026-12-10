// Synthetic transports only: no network, and no response-body or non-read replay.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "./client.js";
import { createStudioFetch, type StudioFetch } from "./fetch.js";

const TOKEN = "studio_fetch_synthetic_unit_token_00000000";
const BASE_URL = "http://127.0.0.1:4191";
const PATH = "/studio/v1/info";
const URL = BASE_URL + PATH;
function transportError(cause: unknown) {
  return Object.assign(new TypeError("fetch failed"), { cause });
}
function stale() { return transportError({ code: "UND_ERR_SOCKET" }); }

afterEach(() => { vi.unstubAllGlobals(); });

describe("Studio fetch stale pooled-socket recovery", () => {
  it.each(["GET", "HEAD"])("%s retries one UND_ERR_SOCKET rejection with the identical input/init", async (method) => {
    const response = new Response(null, { status: 200 });
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(stale()).mockResolvedValueOnce(response);
    const controller = new AbortController();
    const init: RequestInit = { method, headers: { accept: "application/json" }, signal: controller.signal };

    await expect(createStudioFetch(TOKEN, base)(URL, init)).resolves.toBe(response);
    expect(base).toHaveBeenCalledTimes(2);
    expect(base.mock.calls[0]?.[0]).toBe(URL);
    expect(base.mock.calls[1]?.[0]).toBe(base.mock.calls[0]?.[0]);
    expect(base.mock.calls[1]?.[1]).toBe(base.mock.calls[0]?.[1]);
    const sent = base.mock.calls[0]?.[1];
    expect(sent?.method).toBe(method);
    expect(sent?.signal).toBe(controller.signal);
    expect(sent?.credentials).toBe("omit");
    expect(new Headers(sent?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(sent?.headers).get("accept")).toBe("application/json");
    expect(init.headers).toEqual({ accept: "application/json" });
  });

  it("an omitted method is GET and retries once", async () => {
    const response = new Response(null);
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(stale()).mockResolvedValueOnce(response);
    await expect(createStudioFetch(TOKEN, base)(URL)).resolves.toBe(response);
    expect(base).toHaveBeenCalledTimes(2);
    expect(base.mock.calls[0]?.[1]?.method).toBeUndefined();
    expect(base.mock.calls[1]?.[1]).toBe(base.mock.calls[0]?.[1]);
  });

  it.each(["get", "head"])("%s uses the read allowlist without rewriting the init", async (method) => {
    const response = new Response(null);
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(stale()).mockResolvedValueOnce(response);
    await expect(createStudioFetch(TOKEN, base)(URL, { method })).resolves.toBe(response);
    expect(base).toHaveBeenCalledTimes(2);
    expect(base.mock.calls[1]?.[1]?.method).toBe(method);
  });

  it.each([
    { label: "ECONNRESET", cause: { code: "ECONNRESET" } },
    { label: "other side closed", cause: { message: "other side closed" } },
    { label: "socket hang up", cause: { message: "socket hang up" } }
  ])("GET retries the exact $label cause once", async ({ cause }) => {
    const response = new Response(null);
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(transportError(cause)).mockResolvedValueOnce(response);
    await expect(createStudioFetch(TOKEN, base)(URL, { method: "GET" })).resolves.toBe(response);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("GET propagates the second stale-socket failure unchanged after exactly two calls", async () => {
    const first = stale();
    const second = transportError({ code: "ECONNRESET" });
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(first).mockRejectedValueOnce(second);
    await expect(createStudioFetch(TOKEN, base)(URL, { method: "GET" })).rejects.toBe(second);
    expect(base).toHaveBeenCalledTimes(2);
    expect(base.mock.calls[1]?.[1]).toBe(base.mock.calls[0]?.[1]);
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s never retries a stale-socket failure", async (method) => {
    const failure = stale();
    const base = vi.fn<StudioFetch>().mockRejectedValue(failure);
    await expect(createStudioFetch(TOKEN, base)(URL, { method })).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "generic fetch failure", failure: new TypeError("fetch failed") },
    { label: "timeout", failure: transportError({ code: "ETIMEDOUT" }) },
    { label: "inexact cause message", failure: transportError({ message: "socket hang up later" }) },
    { label: "top-level code without a cause", failure: Object.assign(new Error("reset"), { code: "ECONNRESET" }) },
    { label: "non-object rejection", failure: "fetch failed" }
  ])("GET does not retry $label", async ({ failure }) => {
    const base = vi.fn<StudioFetch>().mockRejectedValue(failure);
    await expect(createStudioFetch(TOKEN, base)(URL, { method: "GET" })).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });

  it("an already-aborted signal prevents a stale-socket retry", async () => {
    const controller = new AbortController();
    controller.abort();
    const failure = stale();
    const base = vi.fn<StudioFetch>().mockRejectedValue(failure);
    await expect(createStudioFetch(TOKEN, base)(URL, { signal: controller.signal })).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });

  it("an abort during the first fetch prevents a stale-socket retry", async () => {
    const controller = new AbortController();
    const failure = stale();
    const base = vi.fn<StudioFetch>(async () => { controller.abort(); throw failure; });
    await expect(createStudioFetch(TOKEN, base)(URL, { signal: controller.signal })).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });

  it("a returned 500 Response is returned unchanged without retry", async () => {
    const response = new Response(null, { status: 500 });
    const base = vi.fn<StudioFetch>().mockResolvedValue(response);
    await expect(createStudioFetch(TOKEN, base)(URL, { method: "GET" })).resolves.toBe(response);
    expect(base).toHaveBeenCalledOnce();
  });

  it("StudioClient's default global fetch retries a stale GET once", async () => {
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(stale()).mockResolvedValueOnce(new Response("{}"));
    vi.stubGlobal("fetch", base);
    const client = new StudioClient({ baseUrl: BASE_URL, token: TOKEN });
    await expect(client.send("GET", PATH)).resolves.toEqual({});
    expect(base).toHaveBeenCalledTimes(2);
    expect(base.mock.calls[0]?.[0]).toBe(URL);
    expect(base.mock.calls[1]?.[1]).toBe(base.mock.calls[0]?.[1]);
    expect(new Headers(base.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("StudioClient's default global fetch never retries POST", async () => {
    const failure = stale();
    const base = vi.fn<StudioFetch>().mockRejectedValue(failure);
    vi.stubGlobal("fetch", base);
    const client = new StudioClient({ baseUrl: BASE_URL, token: TOKEN });
    await expect(client.send("POST", PATH, {})).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });

  it("StudioClient does not wrap a caller-supplied transport", async () => {
    const failure = stale();
    const base = vi.fn<StudioFetch>().mockRejectedValue(failure);
    const client = new StudioClient({ baseUrl: BASE_URL, token: TOKEN, fetch: base });
    await expect(client.send("GET", PATH)).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });

  it("StudioClient does not double-wrap a caller-supplied createStudioFetch", async () => {
    const second = transportError({ code: "ECONNRESET" });
    const base = vi.fn<StudioFetch>().mockRejectedValueOnce(stale()).mockRejectedValueOnce(second);
    const client = new StudioClient({ baseUrl: BASE_URL, token: TOKEN, fetch: createStudioFetch(TOKEN, base) });
    await expect(client.send("GET", PATH)).rejects.toBe(second);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("StudioClient never retries a body failure after a Response was returned", async () => {
    const failure = stale();
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(failure); } });
    const base = vi.fn<StudioFetch>().mockResolvedValue(new Response(body));
    vi.stubGlobal("fetch", base);
    const client = new StudioClient({ baseUrl: BASE_URL, token: TOKEN });
    await expect(client.send("GET", PATH)).rejects.toBe(failure);
    expect(base).toHaveBeenCalledOnce();
  });
});
