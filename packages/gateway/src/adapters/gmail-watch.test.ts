import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGmailWatch, isGmailWatchTopicName } from "./gmail-watch.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const NOW = 1_700_000_000_000;
const TOPIC = "projects/mail-agent-123/topics/gmail-inbox";
const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
type ErrorCode = "watch_failed" | "watch_refused";
type Timer = { fn: () => void; ms: number; cancelled: boolean; fired: boolean; cancel(): void };
function response(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, body: null, json: async () => body } as Response;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
// The transport and JSON reader are promise-only fakes: drain microtasks, never real timers or network.
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function fixture(extra: {
  labelIds?: readonly string[]; onError?: (code: ErrorCode) => void;
  deadlineMs?: { watch?: number; stop?: number };
} = {}) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [], timers: Timer[] = [], errors: ErrorCode[] = [];
  const state = { now: NOW, lifetime: 7 * DAY, status: 200, body: undefined as unknown,
    token: randomBytes(24).toString("hex"), tokenCalls: 0, tokenError: undefined as Error | undefined,
    fetchError: undefined as Error | undefined, jsonError: undefined as Error | undefined,
    pendingToken: undefined as Promise<string> | undefined, pendingJson: undefined as Promise<unknown> | undefined,
    pendingCancel: undefined as Promise<void> | undefined, pending: undefined as Promise<Response> | undefined };
  const transport: typeof fetch = async (input, init) => {
    const url = String(input); calls.push({ url, init });
    if (state.fetchError) throw state.fetchError;
    if (state.pending) return state.pending;
    if (url.endsWith("/stop")) return { ...response(null, state.status),
      body: state.pendingCancel ? { cancel: () => state.pendingCancel! } : null } as Response;
    const body = state.body === undefined
      ? { historyId: "90071992547409931234", expiration: String(state.now + state.lifetime) } : state.body;
    const result = response(body, state.status);
    if (state.jsonError) result.json = async () => { throw state.jsonError; };
    if (state.pendingJson) result.json = () => state.pendingJson!;
    return result;
  };
  const watch = createGmailWatch({ topicName: TOPIC, ...extra, fetch: transport, now: () => state.now,
    accessToken: async () => {
      state.tokenCalls++; if (state.tokenError) throw state.tokenError; return state.pendingToken ?? state.token;
    },
    setTimer: (fn, ms) => {
      const timer: Timer = { fn, ms, cancelled: false, fired: false, cancel() { this.cancelled = true; } };
      timers.push(timer); return timer;
    },
    onError: code => { errors.push(code); extra.onError?.(code); }
  });
  const active = () => timers.filter(timer => !timer.cancelled && !timer.fired);
  const next = () => { expect(active()).toHaveLength(1); return active()[0]!; };
  return { watch, state, calls, timers, errors, active, next,
    async fire() { const timer = next(); timer.fired = true; state.now += timer.ms; timer.fn(); await flush(); }
  };
}

describe("Gmail watch registration and renewal", () => {
  it("POSTs the exact default watch request and parses the history id and expiration", async () => {
    const f = fixture();
    expect(await f.watch.start()).toEqual({ historyId: "90071992547409931234", expiration: NOW + 7 * DAY });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(`${BASE}/watch`);
    expect(f.calls[0]!.init?.method).toBe("POST");
    expect(Object.fromEntries(new Headers(f.calls[0]!.init?.headers))).toEqual({
      authorization: `Bearer ${f.state.token}`, "content-type": "application/json"
    });
    expect(f.calls[0]!.init?.redirect).toBe("error");
    expect(JSON.parse(String(f.calls[0]!.init?.body))).toEqual({ topicName: TOPIC, labelIds: ["INBOX"], labelFilterBehavior: "include" });
    expect(f.next().ms).toBe(6 * DAY);
  });

  it.each([["custom", ["IMPORTANT", "Label_1"]], ["empty", []]] as const)("preserves %s label ids", async (_name, labelIds) => {
    const f = fixture({ labelIds }); await f.watch.start();
    expect(JSON.parse(String(f.calls[0]!.init?.body)).labelIds).toEqual(labelIds);
  });

  it.each([
    ["normal", 4 * DAY, 3 * DAY], ["near", 12 * HOUR, HOUR], ["expired", -HOUR, HOUR],
    ["far", 30 * DAY, 6 * DAY]
  ])("clamps the %s expiration renewal delay", async (_name, lifetime, expected) => {
    const f = fixture(); f.state.lifetime = lifetime as number; await f.watch.start();
    expect(f.next().ms).toBe(expected);
  });

  it("calculates the renewal delay from the response completion clock", async () => {
    const f = fixture(), pending = deferred<Response>(); f.state.pending = pending.promise;
    const started = f.watch.start(); await flush(); f.state.now += 2 * HOUR;
    pending.resolve(response({ historyId: "12", expiration: String(NOW + 4 * DAY) }));
    await started; expect(f.next().ms).toBe(3 * DAY - 2 * HOUR);
  });

  it("renews with a freshly supplied token and schedules only one next watch", async () => {
    const f = fixture(); await f.watch.start(); f.state.token = randomBytes(24).toString("hex");
    await f.fire();
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/watch`]);
    expect(new Headers(f.calls[1]!.init?.headers).get("authorization")).toBe(`Bearer ${f.state.token}`);
    expect(f.state.tokenCalls).toBe(2); expect(f.next().ms).toBe(6 * DAY); expect(f.errors).toEqual([]);
  });

  it("retries renewal failures after one minute, five minutes, then every thirty minutes", async () => {
    const f = fixture(); await f.watch.start(); f.state.status = 503;
    for (const delay of [MINUTE, 5 * MINUTE, 30 * MINUTE, 30 * MINUTE]) {
      await f.fire(); expect(f.next().ms).toBe(delay);
    }
    expect(f.errors).toEqual(Array(4).fill("watch_failed"));
    await f.watch.stop(); expect(f.active()).toEqual([]);
  });

  it("resets the retry ladder after a successful renewal", async () => {
    const f = fixture(); await f.watch.start(); f.state.status = 500;
    await f.fire(); expect(f.next().ms).toBe(MINUTE);
    await f.fire(); expect(f.next().ms).toBe(5 * MINUTE);
    f.state.status = 200; await f.fire(); expect(f.next().ms).toBe(6 * DAY);
    f.state.status = 500; await f.fire(); expect(f.next().ms).toBe(MINUTE);
  });

  it.each([401, 403])("reports watch_refused for HTTP %s and keeps retrying at thirty minutes", async status => {
    const f = fixture(); await f.watch.start(); f.state.status = status;
    await f.fire(); expect(f.next().ms).toBe(30 * MINUTE);
    await f.fire(); expect(f.next().ms).toBe(30 * MINUTE);
    expect(f.errors).toEqual(["watch_refused", "watch_refused"]);
    f.state.status = 500; await f.fire(); expect(f.next().ms).toBe(30 * MINUTE);
  });

  it("treats malformed renewal responses as retryable watch failures", async () => {
    const f = fixture(); await f.watch.start(); f.state.body = { historyId: "12", expiration: "invalid" };
    await f.fire(); expect(f.errors).toEqual(["watch_failed"]); expect(f.next().ms).toBe(MINUTE);
  });

  it("does not let a throwing error hook interrupt renewal retries", async () => {
    const f = fixture({ onError: () => { throw new Error("private observer failure"); } });
    await f.watch.start(); f.state.status = 503; await f.fire();
    expect(f.errors).toEqual(["watch_failed"]); expect(f.next().ms).toBe(MINUTE);
  });

  it("cancels renewal and POSTs stop once even with concurrent and repeated stops", async () => {
    const f = fixture(); await f.watch.start(); const timer = f.next();
    const first = f.watch.stop(), second = f.watch.stop(); await Promise.all([first, second]); await f.watch.stop();
    expect(timer.cancelled).toBe(true); expect(f.active()).toEqual([]);
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`]);
    expect(f.calls[1]!.init?.method).toBe("POST"); expect(f.calls[1]!.init?.redirect).toBe("error");
    expect(new Headers(f.calls[1]!.init?.headers).get("authorization")).toBe(`Bearer ${f.state.token}`);
    timer.fn(); await flush(); expect(f.calls).toHaveLength(2); expect(f.active()).toEqual([]);
  });

  it.each(["http", "fetch", "token"] as const)("swallows %s stop errors without retrying stop", async failure => {
    const f = fixture(); await f.watch.start();
    if (failure === "http") f.state.status = 503;
    if (failure === "fetch") f.state.fetchError = new Error(f.state.token);
    if (failure === "token") f.state.tokenError = new Error(f.state.token);
    await expect(f.watch.stop()).resolves.toBeUndefined(); await expect(f.watch.stop()).resolves.toBeUndefined();
    expect(f.calls.filter(call => call.url.endsWith("/stop"))).toHaveLength(failure === "token" ? 0 : 1);
    expect(f.active()).toEqual([]); expect(f.errors).toEqual([]);
  });

  it("waits for an in-flight registration before stop so it cannot leave a new watch active", async () => {
    const f = fixture(), pending = deferred<Response>(); f.state.pending = pending.promise;
    const started = f.watch.start(); await flush(); const stopped = f.watch.stop(); await flush();
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`]); f.state.pending = undefined;
    pending.resolve(response({ historyId: "12", expiration: String(NOW + 7 * DAY) }));
    await Promise.all([started, stopped]);
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`]); expect(f.active()).toEqual([]);
  });

  it.each([200, 403])("does not reschedule or report a late HTTP %s renewal after stop", async status => {
    const f = fixture(); await f.watch.start(); const pending = deferred<Response>(); f.state.pending = pending.promise;
    await f.fire(); const stopped = f.watch.stop(); await flush();
    expect(f.calls.filter(call => call.url.endsWith("/stop"))).toEqual([]); f.state.pending = undefined;
    pending.resolve(response({ historyId: "13", expiration: String(f.state.now + 7 * DAY) }, status)); await stopped;
    expect(f.active()).toEqual([]); expect(f.errors).toEqual([]);
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/watch`, `${BASE}/stop`]);
  });

  it("shares the exact start promise and request before and after registration completes", async () => {
    const f = fixture(), first = f.watch.start(), second = f.watch.start(); expect(second).toBe(first);
    await first; expect(f.watch.start()).toBe(first); expect(f.calls).toHaveLength(1); expect(f.active()).toHaveLength(1);
  });

  it("starts a new lifecycle only after the previous stop finishes", async () => {
    const f = fixture(); await f.watch.start(); const pending = deferred<Response>(); f.state.pending = pending.promise;
    const stopped = f.watch.stop(); await flush(); f.state.pending = undefined;
    const restarted = f.watch.start(); await flush();
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`]);
    pending.resolve(response(null, 204)); await stopped; await restarted;
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`, `${BASE}/watch`]);
    expect(f.active()).toHaveLength(1); await f.watch.stop();
    expect(f.calls.filter(call => call.url.endsWith("/stop"))).toHaveLength(2);
  });

  it("times out a stalled renewal token and follows the existing retry ladder", async () => {
    const f = fixture(); await f.watch.start(); f.state.pendingToken = deferred<string>().promise;
    for (const delay of [MINUTE, 5 * MINUTE, 30 * MINUTE]) {
      await f.fire(); expect(f.next().ms).toBe(30_000);
      await f.fire(); expect(f.next().ms).toBe(delay);
    }
    expect(f.errors).toEqual(Array(3).fill("watch_failed"));
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`]);
  });

  it("aborts a stalled renewal fetch, reports failure and schedules a retry", async () => {
    const f = fixture({ deadlineMs: { watch: 120 } }); await f.watch.start();
    f.state.pending = deferred<Response>().promise; await f.fire();
    const signal = f.calls[1]!.init?.signal;
    expect(signal?.aborted).toBe(false); expect(f.next().ms).toBe(120);
    await f.fire(); expect(signal?.aborted).toBe(true);
    expect(f.errors).toEqual(["watch_failed"]); expect(f.next().ms).toBe(MINUTE);
  });

  it("includes a stalled renewal response body in the watch deadline", async () => {
    const f = fixture(); await f.watch.start(); f.state.pendingJson = deferred<unknown>().promise;
    await f.fire(); const signal = f.calls[1]!.init?.signal;
    expect(f.next().ms).toBe(30_000); await f.fire();
    expect(signal?.aborted).toBe(true);
    expect(f.errors).toEqual(["watch_failed"]); expect(f.next().ms).toBe(MINUTE);
  });

  it.each(["token", "fetch", "body"] as const)("bounds stop during a stalled renewal %s and sends stop once", async stalled => {
    const f = fixture({ deadlineMs: { watch: 120, stop: 40 } }); await f.watch.start();
    if (stalled === "token") f.state.pendingToken = deferred<string>().promise;
    if (stalled === "fetch") f.state.pending = deferred<Response>().promise;
    if (stalled === "body") f.state.pendingJson = deferred<unknown>().promise;
    await f.fire(); const stoppingAt = f.state.now;
    // The renewal retains its stalled promise; the stop request can acquire a fresh token.
    f.state.pendingToken = undefined; f.state.pending = undefined; f.state.pendingJson = undefined;
    let settled = false;
    const stopped = f.watch.stop().then(() => { settled = true; }); await flush();
    expect(settled).toBe(false); expect(f.calls.filter(call => call.url.endsWith("/stop"))).toHaveLength(0);
    expect(f.next().ms).toBe(120); await f.fire();
    expect(settled).toBe(true); await stopped; await f.watch.stop();
    expect(f.state.now - stoppingAt).toBeLessThanOrEqual(160);
    expect(f.calls.filter(call => call.url.endsWith("/stop"))).toHaveLength(1);
    expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it("bounds stop across both a stalled renewal and a stalled stop request", async () => {
    const f = fixture({ deadlineMs: { watch: 120, stop: 40 } }); await f.watch.start();
    f.state.pending = deferred<Response>().promise; await f.fire(); const stoppingAt = f.state.now;
    let settled = false;
    const stopped = f.watch.stop().then(() => { settled = true; }); await flush();
    expect(f.next().ms).toBe(120); await f.fire();
    expect(settled).toBe(false); expect(f.next().ms).toBe(40); await f.fire();
    expect(settled).toBe(true); await stopped;
    expect(f.state.now - stoppingAt).toBe(160);
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/watch`, `${BASE}/stop`]);
    expect(f.calls.slice(1).every(call => call.init?.signal?.aborted)).toBe(true);
    expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it("does not extend shutdown when a restart waiting for stop is itself stopped", async () => {
    const f = fixture({ deadlineMs: { stop: 40 } }); await f.watch.start();
    f.state.pending = deferred<Response>().promise; const firstStop = f.watch.stop(); await flush();
    const restarted = f.watch.start().catch((error: unknown) => error);
    let settled = false;
    const secondStop = f.watch.stop().then(() => { settled = true; }); await flush();
    expect(f.next().ms).toBe(40); await f.fire();
    expect(settled).toBe(true); await Promise.all([firstStop, secondStop]);
    expect(await restarted).toBeInstanceOf(Error);
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`]);
    expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it.each(["before deadline", "after stop completes"] as const)("never POSTs a watch for a token resolving %s after stop", async timing => {
    const f = fixture(), pending = deferred<string>(); await f.watch.start();
    f.state.pendingToken = pending.promise; await f.fire(); f.state.pendingToken = undefined;
    const stopped = f.watch.stop(); await flush();
    if (timing === "before deadline") pending.resolve(f.state.token);
    else await f.fire();
    await stopped; pending.resolve(f.state.token); await flush();
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`]);
    expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it("ignores a watch response that arrives after its deadline and stop", async () => {
    const f = fixture(), pending = deferred<Response>(); await f.watch.start();
    f.state.pending = pending.promise; await f.fire(); f.state.pending = undefined;
    const stopped = f.watch.stop(); await flush(); await f.fire(); await stopped;
    pending.resolve(response({ historyId: "late", expiration: String(f.state.now + 7 * DAY) })); await flush();
    expect(f.calls.filter(call => call.url.endsWith("/stop"))).toHaveLength(1);
    expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it("bounds a stalled stop POST, aborts it and allows a waiting restart", async () => {
    const f = fixture(); await f.watch.start(); f.state.pending = deferred<Response>().promise;
    let settled = false;
    const stopped = f.watch.stop().then(() => { settled = true; }); await flush();
    const signal = f.calls[1]!.init?.signal;
    expect(signal?.aborted).toBe(false); expect(f.next().ms).toBe(10_000);
    f.state.pending = undefined; const restarted = f.watch.start(); await flush();
    expect(f.calls).toHaveLength(2); await f.fire();
    expect(settled).toBe(true); expect(signal?.aborted).toBe(true); await stopped; await restarted;
    expect(f.calls.map(call => call.url)).toEqual([`${BASE}/watch`, `${BASE}/stop`, `${BASE}/watch`]);
    expect(f.errors).toEqual([]); expect(f.next().ms).toBe(6 * DAY);
  });

  it.each(["token", "body"] as const)("bounds a stalled stop %s with the injectable stop deadline", async stalled => {
    const f = fixture({ deadlineMs: { stop: 40 } }); await f.watch.start();
    const token = deferred<string>();
    if (stalled === "token") f.state.pendingToken = token.promise;
    else f.state.pendingCancel = deferred<void>().promise;
    let settled = false;
    const stopped = f.watch.stop().then(() => { settled = true; }); await flush();
    expect(settled).toBe(false); expect(f.next().ms).toBe(40); await f.fire();
    expect(settled).toBe(true); await stopped; token.resolve(f.state.token); await flush();
    expect(f.calls.filter(call => call.url.endsWith("/stop"))).toHaveLength(stalled === "token" ? 0 : 1);
    expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it.each(["token", "fetch", "body"] as const)("rejects an initial stalled %s with a fixed timeout error", async stalled => {
    const f = fixture();
    if (stalled === "token") f.state.pendingToken = deferred<string>().promise;
    if (stalled === "fetch") f.state.pending = deferred<Response>().promise;
    if (stalled === "body") f.state.pendingJson = deferred<unknown>().promise;
    const failure = f.watch.start().catch((error: unknown) => error); await flush();
    expect(f.next().ms).toBe(30_000); await f.fire();
    const error = await failure;
    expect(error).toBeInstanceOf(Error); expect((error as Error).message).toBe("Gmail watch timed out");
    expect((error as Error).cause).toBeUndefined(); expect(f.errors).toEqual([]); expect(f.active()).toEqual([]);
  });

  it.each([
    "", "projects/short/topics/inbox", "projects/Uppercase/topics/inbox", "projects/1mailxx/topics/inbox",
    "projects/mail-agent-/topics/inbox", "projects/mail-agent-123/topics/ab", "projects/mail-agent-123/topics/1abc",
    "projects/mail-agent-123/topics/inbox/extra", "projects/mail-agent-123/topics/in box",
    `projects/a${"b".repeat(30)}/topics/inbox`, `projects/mail-agent-123/topics/A${"b".repeat(255)}`,
    `${TOPIC}?query=1`, `${TOPIC}\n`
  ])("rejects an invalid topic before any request: %j", topicName => {
    expect(() => createGmailWatch({ topicName, accessToken: async () => "unused" })).toThrow(TypeError);
  });

  it.each([
    "projects/a1234b/topics/Abc", `projects/a${"b".repeat(28)}c/topics/A${"b".repeat(254)}`,
    "projects/mail-agent-123/topics/A._~%+-"
  ])("accepts valid topic syntax and length boundaries: %s", topicName => {
    expect(() => createGmailWatch({ topicName, accessToken: async () => "unused" })).not.toThrow();
  });

  it.each([400, 401, 403, 500])("uses a fixed HTTP %s error without response body or token text", async status => {
    const f = fixture(); f.state.status = status; f.state.body = { error: `private-body:${f.state.token}` };
    await expect(f.watch.start()).rejects.toThrow(new RegExp(`^Gmail watch failed \\(HTTP ${status}\\)$`));
    expect(f.active()).toEqual([]);
  });

  it.each([
    ["null", null], ["array", []], ["missing fields", {}], ["numeric history id", { historyId: 12, expiration: String(NOW) }],
    ["empty history id", { historyId: "", expiration: String(NOW) }],
    ["numeric expiration", { historyId: "12", expiration: NOW }],
    ...["", "invalid", "Infinity", "NaN", "-1", "0", "1.5", "9007199254740992"].map(expiration =>
      [`invalid expiration ${expiration}`, { historyId: "12", expiration }])
  ])("rejects a malformed watch response: %s", async (_name, body) => {
    const f = fixture(); f.state.body = body; await expect(f.watch.start()).rejects.toThrow(/^Gmail watch response malformed$/);
    expect(f.active()).toEqual([]);
  });

  it.each(["fetch", "token", "json"] as const)("sanitizes %s exceptions that contain token and body text", async failure => {
    const f = fixture(), privateError = new Error(`private-body:${f.state.token}`);
    if (failure === "fetch") f.state.fetchError = privateError;
    if (failure === "token") f.state.tokenError = privateError;
    if (failure === "json") f.state.jsonError = privateError;
    const error: unknown = await f.watch.start().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(failure === "json" ? "Gmail watch response malformed" : "Gmail watch failed");
    expect((error as Error).cause).toBeUndefined(); expect(f.active()).toEqual([]);
  });

  it("allows an explicit retry after an initial registration failure without duplicate timers", async () => {
    const f = fixture(); f.state.status = 503; await expect(f.watch.start()).rejects.toThrow();
    f.state.status = 200; await f.watch.start(); expect(f.calls).toHaveLength(2); expect(f.active()).toHaveLength(1);
  });
});

describe("isGmailWatchTopicName", () => {
  it("is the pure check createGmailWatch applies: a full topic name, matched in whole", () => {
    expect(isGmailWatchTopicName(TOPIC)).toBe(true);
    for (const bad of ["gmail-inbox", `${TOPIC}\n`, "projects/p/topics/gmail-inbox", "", undefined, null, 7, {}]) {
      expect(isGmailWatchTopicName(bad), String(bad)).toBe(false);
      expect(() => createGmailWatch({ topicName: bad as string, accessToken: async () => "t" })).toThrow("Invalid Gmail watch topic name");
    }
  });

  it("creates no fetch and no timer", () => {
    const calls: string[] = [];
    isGmailWatchTopicName(TOPIC);
    createGmailWatch({ topicName: TOPIC, accessToken: async () => "t", fetch: async () => { calls.push("fetch"); return response({}); }, setTimer: () => { calls.push("timer"); return { cancel() {} }; } });
    expect(calls).toEqual([]);
  });
});
