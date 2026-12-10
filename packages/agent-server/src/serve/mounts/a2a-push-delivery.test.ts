import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { createPushDispatcher, isBlockedPushAddress, type PushDnsLookup, type PushPost } from "./a2a-push-delivery.js";
import { MemoryPushConfigStore, type PushConfig, type PushConfigStore } from "./a2a-push.js";
import { PUSH_SIGNATURE_HEADER, pushJwks, verifyPushRequest } from "./a2a-push-signing.js";
import * as pushSigning from "./a2a-push-signing.js";

vi.mock("node:https", () => ({ request: vi.fn() }));
vi.mock("node:dns", () => ({ lookup: vi.fn() }));
// All transport and DNS calls are in-memory doubles; no sockets or external requests.
const url = "https://webhook.example/updates";
const token = "fixture-notification-token", credentials = "fixture-bearer-credential";
const payload = { statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } };
const forbidden = [
  "0.0.0.0", "0.2.3.4", "10.1.2.3", "127.0.0.1", "127.255.255.254", "169.254.1.1",
  "172.16.0.1", "172.31.255.254", "192.168.1.1", "100.64.0.1", "100.127.255.254",
  "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
  "::", "::1", "0:0:0:0:0:0:0:1", "fc00::1", "fdff::1", "fe80::1", "febf::1", "fec0::1", "ff02::1",
  "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.1.1", "::ffff:172.16.0.1",
  "::ffff:192.168.1.1", "::ffff:0.0.0.0", "::ffff:224.0.0.1", "0:0:0:0:0:ffff:c0a8:101",
  "::127.0.0.1", "64:ff9b::a00:1", "64:ff9b:1::1", "2002:7f00:1::1", "2001:0::1",
  "fe80::1%en0", "not-an-address", "", "999.1.1.1"
];
const answers = (...addresses: string[]): LookupAddress[] => addresses.map((address) => ({ address, family: isIP(address) }));
function connect(lookup: LookupFunction, hostname: string, options: LookupOptions = { all: true }) {
  return new Promise<{ address: string | LookupAddress[]; family?: number }>((resolve, reject) => {
    lookup(hostname, options, (error, address, family) => error ? reject(error) : resolve({ address, family }));
  });
}
function setup(config: Partial<PushConfig> = {}, authorize?: (taskId: string) => Promise<boolean>) {
  const store = new MemoryPushConfigStore(); store.set("t1", { url, ...config });
  const lookup = vi.fn<PushDnsLookup>((_host, _options, callback) => callback(null, answers("93.184.216.34")));
  const send = vi.fn<() => Promise<{ status: number }>>().mockResolvedValue({ status: 204 });
  const connected = vi.fn();
  const post = vi.fn<PushPost>(async (destination, init) => {
    const host = destination.hostname.replace(/^\[|\]$/g, "");
    if (!isIP(host)) connected(await connect(init.lookup, host));
    return send();
  });
  const sleep = vi.fn(async (_ms: number) => {}), now = vi.fn(() => 1000);
  return { store, lookup, send, post, connected, sleep, now,
    dispatcher: createPushDispatcher({ store, post, lookup, sleep, now, ...(authorize === undefined ? {} : { authorize }) }) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
// Exercise the real default adapter against an in-memory HTTPS request/response boundary.
function mockHttps(chunks: Buffer[] = [], status = 204, mode: "end" | "timeout" | "abort" = "end") {
  const attempts: { destination: URL; options: RequestOptions; end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }[] = [];
  vi.mocked(request).mockImplementation(((destination: URL, options: RequestOptions, receive: (res: IncomingMessage) => void) => {
    let destroyed = false;
    const response = new EventEmitter(), req = new EventEmitter();
    Object.assign(response, { statusCode: status, destroy: vi.fn((error: Error) => {
      destroyed = true; response.emit("error", error); return response;
    }) });
    const destroy = vi.fn((error: Error) => { destroyed = true; req.emit("error", error); return req; });
    const end = vi.fn((_body: string) => { queueMicrotask(() => {
      if (mode === "timeout") { req.emit("timeout"); return; }
      options.lookup!(destination.hostname, { all: true }, (error) => {
        if (error) { req.emit("error", error); return; }
        receive(response as unknown as IncomingMessage);
        for (const chunk of chunks) { if (destroyed) return; response.emit("data", chunk); }
        if (!destroyed) response.emit(mode === "abort" ? "aborted" : "end");
      });
    }); });
    Object.assign(req, { destroy, end });
    attempts.push({ destination, options, end, destroy });
    return req as unknown as ClientRequest;
  }) as typeof request);
  return attempts;
}
afterEach(() => { vi.restoreAllMocks(); vi.mocked(request).mockReset(); vi.mocked(dnsLookup).mockReset(); });

describe("push address classifier", () => {
  it.each(forbidden)("refuses nonpublic or malformed address %s", (address) => expect(isBlockedPushAddress(address)).toBe(true));
  it.each(["93.184.216.34", "8.8.8.8", "172.15.1.1", "172.32.1.1", "100.63.1.1", "100.128.1.1",
    "2001:4860:4860::8888", "2606:4700:4700::1111", "::ffff:8.8.8.8"])("allows public address %s", (address) => {
    expect(isBlockedPushAddress(address)).toBe(false);
  });
});

describe("push dispatcher", () => {
  it("refreshes the exact-byte signature and jti on every retry without changing receiver authentication", async () => {
    const h = setup({ token, authentication: { scheme: "Bearer", credentials } });
    let clock = 100_000;
    h.now.mockImplementation(() => clock);
    h.sleep.mockImplementation(async (ms) => { clock += ms; });
    h.send.mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 429 });
    const post = h.post.getMockImplementation()!;
    const captured: Array<{ body: string; headers: Headers; now: number }> = [];
    h.post.mockImplementation(async (destination, init) => {
      captured.push({ body: init.body, headers: new Headers(init.headers), now: clock });
      return post(destination, init);
    });
    const event = { statusUpdate: { taskId: "t1", contextId: "c1", note: "café \\n signed bytes", sequence: 1 } };
    const body = JSON.stringify(event);
    const pending = h.dispatcher.notify("t1", event);
    event.statusUpdate.sequence = 999;
    expect(await pending).toEqual({ delivered: 1, failed: 0 });
    expect(captured).toHaveLength(3);
    const signatures: string[] = [], ids: string[] = [];
    for (const attempt of captured) {
      const signature = attempt.headers.get(PUSH_SIGNATURE_HEADER);
      expect(signature).toBeTypeOf("string");
      expect(attempt.body).toBe(body);
      expect(verifyPushRequest(signature!, attempt.body, pushJwks(), attempt.now)).toEqual({ ok: true });
      expect(verifyPushRequest(signature!, `${attempt.body} `, pushJwks(), attempt.now).ok).toBe(false);
      expect(attempt.headers.get("authorization")).toBe(`Bearer ${credentials}`);
      expect(attempt.headers.get("X-A2A-Notification-Token")).toBe(token);
      const claims = JSON.parse(Buffer.from(signature!.split(".")[1]!, "base64url").toString("utf8"));
      expect(claims.iat).toBe(Math.floor(attempt.now / 1000));
      signatures.push(signature!); ids.push(claims.jti);
    }
    expect(new Set(signatures).size).toBe(3); expect(new Set(ids).size).toBe(3);
    expect(h.sleep.mock.calls).toEqual([[500], [2000]]);
  });

  it("retries signing failures inside the attempt boundary before making a POST", async () => {
    const h = setup();
    const signing = vi.spyOn(pushSigning, "signPushRequest").mockImplementationOnce(() => { throw new Error("fixture signing unavailable"); });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(signing).toHaveBeenCalledTimes(2); expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.sleep.mock.calls).toEqual([[500]]);
    const init = h.post.mock.calls[0]![1];
    expect(verifyPushRequest(init.headers.get(PUSH_SIGNATURE_HEADER)!, init.body, pushJwks(), h.now())).toEqual({ ok: true });
  });

  it("posts the exact StreamResponse with notification token and Bearer headers to every config", async () => {
    const h = setup({ token, authentication: { scheme: "bEaReR", credentials } });
    h.store.set("t1", { url: "https://second.example/updates" });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 2, failed: 0 });
    expect(h.post).toHaveBeenCalledTimes(2);
    const [destination, init] = h.post.mock.calls[0]!;
    expect(destination.href).toBe(url); expect(init.body).toBe(JSON.stringify(payload));
    expect(init.lookup).toBeTypeOf("function");
    const headers = new Headers(init.headers);
    expect(headers.get("content-type")).toBe("application/a2a+json");
    expect(headers.get("X-A2A-Notification-Token")).toBe(token);
    expect(headers.get("authorization")).toBe(`Bearer ${credentials}`);
    const secondHeaders = h.post.mock.calls[1]![1].headers;
    expect(secondHeaders.has("authorization")).toBe(false); expect(secondHeaders.has("X-A2A-Notification-Token")).toBe(false);
  });
  it("supports legacy Bearer schemes and an explicitly empty notification token", async () => {
    const h = setup({ token: "", authentication: { schemes: ["Bearer"], credentials } });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    const headers = h.post.mock.calls[0]![1].headers;
    expect(headers.get("authorization")).toBe(`Bearer ${credentials}`); expect(headers.has("X-A2A-Notification-Token")).toBe(true);
  });
  it.each([{ scheme: "Bearer" }])("fails unsupported or incomplete authentication closed: %j", async (authentication) => {
    const h = setup({ authentication });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.post).not.toHaveBeenCalled();
  });
  it("delivers Basic credentials as Authorization: Basic <credentials>", async () => {
    // Basic credentials are the caller's base64 user:pass; they go out exactly as supplied.
    const h = setup({ token, authentication: { scheme: "Basic", credentials } });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    const headers = h.post.mock.calls[0]![1].headers;
    expect(headers.get("authorization")).toBe(`Basic ${credentials}`);
    expect(headers.get("X-A2A-Notification-Token")).toBe(token); expect(headers.has(PUSH_SIGNATURE_HEADER)).toBe(true);
  });
  it("sends another pre-emptive token scheme with its credentials", async () => {
    const h = setup({ authentication: { scheme: "DPoP", credentials } });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(h.post.mock.calls[0]![1].headers.get("authorization")).toBe(`DPoP ${credentials}`);
  });
  it("sends the first sendable legacy scheme in the order listed", async () => {
    const h = setup({ authentication: { schemes: ["Digest", "Basic", "Bearer"], credentials } });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(h.post.mock.calls[0]![1].headers.get("authorization")).toBe(`Basic ${credentials}`);
  });
  // A store can hold configs Create never saw; delivery applies Create's rule again and sends nothing for a refusal.
  const storedRefusals: Array<[string, NonNullable<PushConfig["authentication"]>]> = [
    ["a challenge scheme", { scheme: "Digest", credentials }],
    ["a legacy list of challenge schemes only", { schemes: ["Negotiate", "NTLM"], credentials }],
    ["a legacy list with a malformed entry", { schemes: ["Bearer", "Bearer token"], credentials }],
    ["a scheme with CR LF", { scheme: "Bearer\r\nX-Injected: 1", credentials }],
    ["credentials with CR LF", { scheme: "Bearer", credentials: `${credentials}\r\nX-Injected: 1` }],
    ["credentials with NUL", { scheme: "Basic", credentials: `${credentials}\u0000` }],
    ["blank credentials", { scheme: "Basic", credentials: " " }],
    ["an inherited scheme", Object.assign(Object.create({ scheme: "Bearer" }), { credentials })]
  ];
  it.each(storedRefusals)("fails stored authentication with %s closed", async (_label, authentication) => {
    const h = setup({ authentication });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.post).not.toHaveBeenCalled();
  });
  it.each([200, 201, 202, 204, 299])("accepts HTTP %i without retry", async (status) => {
    const h = setup(); h.send.mockResolvedValue({ status });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(h.post).toHaveBeenCalledTimes(1); expect(h.sleep).not.toHaveBeenCalled();
  });
  it.each([429, 500, 502, 503, 599])("retries HTTP %i at 500ms and 2000ms and looks up each connection", async (status) => {
    const h = setup(); h.send.mockResolvedValue({ status });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.post).toHaveBeenCalledTimes(3); expect(h.lookup).toHaveBeenCalledTimes(3);
    expect(h.sleep.mock.calls).toEqual([[500], [2000]]);
  });
  it("an authorize guard revoked between attempts stops the retry (fail closed)", async () => {
    let allowed = true;
    const authorize = vi.fn(async (_taskId: string) => allowed);
    const h = setup({}, authorize); h.send.mockImplementation(async () => { allowed = false; return { status: 503 }; });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.post).toHaveBeenCalledTimes(1); expect(authorize).toHaveBeenCalledWith("t1");
  });
  it.each([["denies", async () => false], ["throws", async () => { throw new Error("policy store down"); }]] as const)(
    "an authorize guard that %s sends nothing for any config of the task", async (_label, guard) => {
      const h = setup({}, guard); h.store.set("t1", { url: "https://second.example/hook" });
      expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 2 });
      expect(h.post).not.toHaveBeenCalled();
    });
  it.each([300, 301, 302, 303, 307, 308, 400, 401, 403, 404, 408, 422])("never retries HTTP %i", async (status) => {
    const h = setup(); h.send.mockResolvedValue({ status });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.post).toHaveBeenCalledTimes(1); expect(h.sleep).not.toHaveBeenCalled();
  });
  it("retries network failures and stops immediately after success", async () => {
    const h = setup(); h.send.mockRejectedValueOnce(new TypeError("network failure"));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(h.post).toHaveBeenCalledTimes(2); expect(h.sleep.mock.calls).toEqual([[500]]);
  });
  it("stops after three network failures without exposing their messages", async () => {
    const h = setup({ token, authentication: { scheme: "Bearer", credentials } });
    const log = vi.spyOn(console, "log"), warn = vi.spyOn(console, "warn"), error = vi.spyOn(console, "error");
    h.send.mockRejectedValue(new Error(`${token}:${credentials}`));
    const result = await h.dispatcher.notify("t1", payload);
    expect(result).toEqual({ delivered: 0, failed: 1 }); expect(h.post).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toContain(token); expect(JSON.stringify(result)).not.toContain(credentials);
    expect(log).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
  });
  it("uses a fresh 10-second AbortSignal.timeout for each attempt and retries timeout failures", async () => {
    const h = setup(); const controllers: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController(); controllers.push(controller); return controller.signal;
    });
    h.post.mockImplementation(async (_destination, init) => {
      const signal = init.signal; expect(signal).toBe(controllers.at(-1)!.signal);
      queueMicrotask(() => controllers.at(-1)!.abort(new DOMException("Timed out", "TimeoutError")));
      return new Promise<{ status: number }>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(timeout.mock.calls).toEqual([[10000], [10000], [10000]]);
    expect(new Set(controllers.map((controller) => controller.signal)).size).toBe(3);
    expect(h.post).toHaveBeenCalledTimes(3); expect(h.sleep.mock.calls).toEqual([[500], [2000]]);
  });
  it("bounds a hung connection-time DNS lookup with the attempt timeout", async () => {
    const h = setup(); h.lookup.mockImplementation(() => {});
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController(); queueMicrotask(() => controller.abort()); return controller.signal;
    });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(timeout.mock.calls).toEqual([[10000], [10000], [10000]]);
    expect(h.lookup).toHaveBeenCalledTimes(3); expect(h.send).not.toHaveBeenCalled();
  });
  it.each(forbidden)("refuses connection-time DNS address %s without sending", async (address) => {
    const h = setup(); h.lookup.mockImplementation((_host, _options, callback) => callback(null, answers(address)));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.connected).not.toHaveBeenCalled(); expect(h.send).not.toHaveBeenCalled(); expect(h.sleep).not.toHaveBeenCalled();
  });
  it.each([{ addresses: ["93.184.216.34", "127.0.0.1"] }, { addresses: ["::1", "2606:4700:4700::1111"] }, { addresses: [] }])("refuses mixed or empty connection answers $addresses", async ({ addresses }) => {
    const h = setup(); h.lookup.mockImplementation((_host, _options, callback) => callback(null, answers(...addresses)));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.send).not.toHaveBeenCalled();
  });
  it.each([["93.184.216.34", "127.0.0.1"], ["127.0.0.1"]])("rejects a changed connection answer after an earlier public answer: %j", async (...addresses) => {
    const h = setup();
    h.lookup.mockImplementationOnce((_host, _options, callback) => callback(null, answers("93.184.216.34")))
      .mockImplementation((_host, _options, callback) => callback(null, answers(...addresses)));
    // An independent earlier DNS answer cannot authorize the actual connection.
    await new Promise<void>((resolve) => h.lookup("webhook.example", { all: true }, () => resolve()));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.lookup).toHaveBeenCalledTimes(2); expect(h.send).not.toHaveBeenCalled();
  });
  it("revalidates DNS on retry instead of reusing a previously public answer", async () => {
    const h = setup(); h.lookup.mockImplementationOnce((_host, _options, callback) => callback(null, answers("93.184.216.34")))
      .mockImplementation((_host, _options, callback) => callback(null, answers("127.0.0.1")));
    h.send.mockResolvedValue({ status: 503 });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.send).toHaveBeenCalledTimes(1); expect(h.lookup).toHaveBeenCalledTimes(2); expect(h.sleep.mock.calls).toEqual([[500]]);
  });
  it("does not send or leak a resolver failure", async () => {
    const h = setup(); h.lookup.mockImplementation((_host, _options, callback) => callback(new Error(credentials), []));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.send).not.toHaveBeenCalled(); expect(h.lookup).toHaveBeenCalledTimes(3);
  });
  it("returns only checked public answers in all-address mode", async () => {
    const h = setup(); const publicAnswers = answers("93.184.216.34", "2606:4700:4700::1111");
    h.lookup.mockImplementation((_host, _options, callback) => callback(null, publicAnswers));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(h.connected).toHaveBeenCalledWith({ address: publicAnswers, family: undefined });
    expect(h.lookup.mock.calls[0]!.slice(0, 2)).toEqual(["webhook.example", { all: true }]);
  });
  it("supports single-address and family-constrained callbacks without filtering before validation", async () => {
    const h = setup(); h.lookup.mockImplementation((_host, _options, callback) => callback(null, answers("93.184.216.34", "2606:4700:4700::1111")));
    h.post.mockImplementation(async (_destination, init) => {
      expect(await connect(init.lookup, "webhook.example", { family: 6 })).toEqual({ address: "2606:4700:4700::1111", family: 6 });
      return { status: 204 };
    });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    h.lookup.mockImplementation((_host, _options, callback) => callback(null, answers("127.0.0.1", "2606:4700:4700::1111")));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(h.sleep).not.toHaveBeenCalled();
  });
  it.each([
    Object.create({ address: "93.184.216.34", family: 4 }),
    { address: "93.184.216.34", family: 6 }
  ])("refuses inherited or mismatched DNS record fields", async (record) => {
    const h = setup(); h.lookup.mockImplementation((_host, _options, callback) => callback(null, [record]));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.send).not.toHaveBeenCalled();
  });
  it.each(["https://127.1/hook", "https://2130706433/hook", "https://0x7f000001/hook", "https://[::ffff:127.0.0.1]/hook",
    "https://[::]/hook", "https://localhost./hook", "https://sub.localhost/hook", "http://webhook.example/updates",
    "https://user:pass@webhook.example/", "https://webhook.example/#fragment", "not a url"])("refuses unsafe URL %s even in an internal store", async (unsafeUrl) => {
    const h = setup({ url: unsafeUrl });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.post).not.toHaveBeenCalled();
  });
  it("allows public literal IPv4 and IPv6 URLs without DNS", async () => {
    const h = setup({ url: "https://[2606:4700:4700::1111]/hook" });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    h.store.set("t2", { url: "https://8.8.8.8/hook" });
    expect(await h.dispatcher.notify("t2", payload)).toEqual({ delivered: 1, failed: 0 }); expect(h.lookup).not.toHaveBeenCalled();
  });
  it("continues to other configurations after a refused destination", async () => {
    const h = setup({ url: "https://127.0.0.1/" }); h.store.set("t1", { url });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 1 }); expect(h.post).toHaveBeenCalledTimes(1);
  });
  it("serializes all retries and configurations per task but lets different tasks progress", async () => {
    const h = setup(); h.store.set("t2", { url: "https://other.example/updates" });
    const started = deferred<void>(), release = deferred<{ status: number }>();
    h.send.mockImplementationOnce(async () => { started.resolve(); return release.promise; });
    const mutable = { statusUpdate: { taskId: "t1", sequence: 1 } };
    const first = h.dispatcher.notify("t1", mutable); await started.promise;
    const second = h.dispatcher.notify("t1", { statusUpdate: { taskId: "t1", sequence: 2 } }); mutable.statusUpdate.sequence = 999;
    expect(await h.dispatcher.notify("t2", { task: { id: "t2" } })).toEqual({ delivered: 1, failed: 0 }); expect(h.post).toHaveBeenCalledTimes(2);
    release.resolve({ status: 503 });
    expect(await first).toEqual({ delivered: 1, failed: 0 }); expect(await second).toEqual({ delivered: 1, failed: 0 });
    expect(h.post.mock.calls.map((call) => JSON.parse(call[1].body))).toEqual([
      { statusUpdate: { taskId: "t1", sequence: 1 } }, { task: { id: "t2" } },
      { statusUpdate: { taskId: "t1", sequence: 1 } }, { statusUpdate: { taskId: "t1", sequence: 2 } }
    ]);
  });
  it.each(["deleted", "replaced", "re-registered"])("skips a %s callback snapshot while an earlier callback is stalled", async (mode) => {
    const h = setup({ id: "a" });
    const old = h.store.set("t1", { id: "b", url: "https://old.example/updates", token,
      authentication: { scheme: "Bearer", credentials } });
    const started = deferred<void>(), release = deferred<{ status: number }>();
    h.send.mockImplementationOnce(async () => { started.resolve(); return release.promise; });
    const pending = h.dispatcher.notify("t1", payload); await started.promise;
    if (mode === "deleted") h.store.delete("t1", old.id);
    else h.store.set("t1", mode === "re-registered" ? old : { id: old.id, url: "https://new.example/updates" });
    release.resolve({ status: 204 });
    expect(await pending).toEqual({ delivered: 1, failed: 1 });
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0]![0].href).toBe(url);
    if (mode !== "deleted") {
      expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 2, failed: 0 });
      expect(h.post.mock.calls[2]![0].href).toBe(mode === "re-registered" ? old.url : "https://new.example/updates");
      expect(h.post.mock.calls[2]![1].headers.get("authorization")).toBe(mode === "re-registered" ? `Bearer ${credentials}` : null);
    }
  });
  it.each(["deleted", "replaced"])("does not retry a %s callback with its old credentials", async (mode) => {
    const h = setup({ id: "a", token, authentication: { scheme: "Bearer", credentials } });
    h.store.set("t1", { id: "b", url: "https://second.example/updates" });
    const started = deferred<void>(), release = deferred<{ status: number }>();
    h.send.mockImplementationOnce(async () => { started.resolve(); return release.promise; });
    const pending = h.dispatcher.notify("t1", payload); await started.promise;
    if (mode === "deleted") h.store.delete("t1", "a");
    else h.store.set("t1", { id: "a", url: "https://new.example/updates" });
    release.resolve({ status: 503 });
    expect(await pending).toEqual({ delivered: 1, failed: 1 });
    expect(h.post.mock.calls.map(([destination]) => destination.href)).toEqual([url, "https://second.example/updates"]);
    expect(h.post.mock.calls[1]![1].headers.has("authorization")).toBe(false);
  });
  it.each(["deleted", "replaced"])("rechecks a %s callback after awaited authorization", async (mode) => {
    const started = deferred<void>(), release = deferred<boolean>();
    const h = setup({ id: "a" }, async () => { started.resolve(); return release.promise; });
    const pending = h.dispatcher.notify("t1", payload); await started.promise;
    if (mode === "deleted") h.store.delete("t1", "a");
    else h.store.set("t1", { id: "a", url: "https://new.example/updates" });
    release.resolve(true);
    expect(await pending).toEqual({ delivered: 0, failed: 1 });
    expect(h.post).not.toHaveBeenCalled();
  });
  it("uses own config and authentication fields, not inherited credentials", async () => {
    const config = Object.assign(Object.create({ token, authentication: { scheme: "Bearer", credentials } }), { id: "c1", taskId: "t1", url }) as PushConfig;
    const h = setup(); vi.spyOn(h.store, "list").mockReturnValue([config]);
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    const headers = h.post.mock.calls[0]![1].headers;
    expect(headers.has("authorization")).toBe(false); expect(headers.has("X-A2A-Notification-Token")).toBe(false);
    config.authentication = Object.assign(Object.create({ credentials }), { scheme: "Bearer" });
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.post).toHaveBeenCalledTimes(1);
  });
  it("refuses inherited response status", async () => {
    const h = setup(); h.send.mockResolvedValue(Object.create({ status: 204 }));
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(h.post).toHaveBeenCalledTimes(1);
  });
  it("returns empty counts for unknown tasks", async () => {
    const h = setup(); expect(await h.dispatcher.notify("absent", payload)).toEqual({ delivered: 0, failed: 0 }); expect(h.post).not.toHaveBeenCalled();
  });
  it("sanitizes serialization and store errors and leaves the task queue usable", async () => {
    const h = setup();
    await expect(h.dispatcher.notify("t1", { toJSON() { throw new Error(credentials); } })).rejects.toThrow("Push delivery unavailable");
    const list = vi.spyOn(h.store, "list").mockImplementationOnce(() => { throw new Error(token); });
    await expect(h.dispatcher.notify("t1", payload)).rejects.toThrow("Push delivery unavailable"); list.mockRestore();
    expect(await h.dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 }); expect(h.post).toHaveBeenCalledTimes(1);
  });
  it("handles a store throwing before any credentials can escape", async () => {
    const h = setup(); const store: PushConfigStore = { ...h.store, set: h.store.set.bind(h.store), delete: h.store.delete.bind(h.store),
      list() { throw new Error(`${token}:${credentials}`); } };
    const dispatcher = createPushDispatcher({ store, post: h.post, lookup: h.lookup, sleep: h.sleep, now: h.now });
    const error = await dispatcher.notify("t1", payload).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error); expect((error as Error).message).toBe("Push delivery unavailable"); expect((error as Error).cause).toBeUndefined();
  });
});

describe("default HTTPS transport", () => {
  it("passes the exact signed body and signature through the native HTTPS boundary", async () => {
    const h = setup({ token, authentication: { scheme: "Bearer", credentials } }), attempts = mockHttps();
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    const attempt = attempts[0]!, body = attempt.end.mock.calls[0]![0];
    const headers = new Headers(attempt.options.headers as Record<string, string>);
    const signature = headers.get(PUSH_SIGNATURE_HEADER);
    expect(signature).toBeTypeOf("string"); expect(body).toBe(JSON.stringify(payload));
    expect(verifyPushRequest(signature!, body, pushJwks(), h.now())).toEqual({ ok: true });
    expect(verifyPushRequest(signature!, `${body} `, pushJwks(), h.now()).ok).toBe(false);
    expect(headers.get("authorization")).toBe(`Bearer ${credentials}`);
    expect(headers.get("X-A2A-Notification-Token")).toBe(token);
  });

  it("uses connection-time guarded lookup, original TLS host, POST, timeout and no reusable agent", async () => {
    const h = setup({ token, authentication: { scheme: "Bearer", credentials } }); const attempts = mockHttps();
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(attempts).toHaveLength(1);
    const attempt = attempts[0]!;
    expect(attempt.destination.href).toBe(url); expect(attempt.destination.hostname).toBe("webhook.example");
    expect(attempt.options).toMatchObject({ method: "POST", timeout: 10000, agent: false });
    expect(attempt.options.lookup).toBeTypeOf("function"); expect(attempt.options.signal).toBeInstanceOf(AbortSignal);
    expect(attempt.options.servername).toBeUndefined(); expect(attempt.options.rejectUnauthorized).not.toBe(false);
    expect(attempt.options.headers).toMatchObject({ "content-type": "application/a2a+json", "x-a2a-notification-token": token, authorization: `Bearer ${credentials}` });
    expect(attempt.end).toHaveBeenCalledWith(JSON.stringify(payload)); expect(h.lookup).toHaveBeenCalledTimes(1);
  });
  it("defaults to node DNS lookup with all:true", async () => {
    const h = setup(); mockHttps();
    vi.mocked(dnsLookup).mockImplementation(h.lookup as typeof dnsLookup);
    const dispatcher = createPushDispatcher({ store: h.store, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 1, failed: 0 });
    expect(h.lookup.mock.calls[0]!.slice(0, 2)).toEqual(["webhook.example", { all: true }]);
  });
  it.each([{ addresses: ["93.184.216.34", "127.0.0.1"] }, { addresses: ["127.0.0.1"] },
    { addresses: ["::ffff:127.0.0.1"] }, { addresses: ["::"] }])("refuses native connection answers $addresses", async ({ addresses }) => {
    const h = setup(); const attempts = mockHttps();
    h.lookup.mockImplementation((_host, _options, callback) => callback(null, answers(...addresses)));
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(attempts).toHaveLength(1); expect(h.sleep).not.toHaveBeenCalled();
  });
  it("uses the checked single public address in single-address socket mode", async () => {
    const h = setup(); mockHttps();
    await createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now }).notify("t1", payload);
    const options = vi.mocked(request).mock.calls[0]![1] as RequestOptions;
    expect(await connect(options.lookup!, "webhook.example", {})).toEqual({ address: "93.184.216.34", family: 4 });
  });
  it("does not follow a native 302 redirect", async () => {
    const h = setup(); const attempts = mockHttps([], 302);
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(attempts).toHaveLength(1); expect(h.sleep).not.toHaveBeenCalled();
  });
  it("looks up again for every native retry", async () => {
    const h = setup(); const attempts = mockHttps([], 503);
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 });
    expect(attempts).toHaveLength(3); expect(h.lookup).toHaveBeenCalledTimes(3);
  });
  it.each([0, 65536, 65537])("caps discarded response bodies at 64 KiB: %i bytes", async (size) => {
    const h = setup(); mockHttps([Buffer.alloc(Math.min(size, 65536)), Buffer.alloc(Math.max(0, size - 65536))], 200);
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual(size <= 65536 ? { delivered: 1, failed: 0 } : { delivered: 0, failed: 1 });
  });
  it.each(["timeout", "abort"] as const)("handles native %s without leaking details", async (mode) => {
    const h = setup(); const attempts = mockHttps([], 200, mode);
    const dispatcher = createPushDispatcher({ store: h.store, lookup: h.lookup, sleep: h.sleep, now: h.now });
    expect(await dispatcher.notify("t1", payload)).toEqual({ delivered: 0, failed: 1 }); expect(attempts).toHaveLength(3);
    if (mode === "timeout") expect(attempts[0]!.destroy).toHaveBeenCalledTimes(1);
  });
});
