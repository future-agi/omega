// Cron mutations through the mount, real SQLite storage and bound thread authorization.
// Only the Studio HTTP boundary is replaced, so dispatch and refusal assertions see every request.
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { StudioDevStore, type StudioProject } from "@omega/studio";
import { parseStudioCronSchedule, studioCronNotFoundSentence } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServeAuthHandlers, ServeAuthRequest } from "./auth/actions.js";
import { bindThreadResourceAuth } from "./auth/thread-resources.js";
import { isServeCronPath, serveCronFire, serveCrons } from "./crons.js";
import type { ServeMountContext } from "./mounts/types.js";

const AT = "2026-11-12T10:00:30.000Z";
const PRIVATE_INPUT = "private-cron-input";
const TOKEN = "synthetic-loopback-cron-token";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture(auth?: ServeAuthHandlers) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cron-update-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const upstream = { host: "127.0.0.1", port: 9876, token: TOKEN };
  const replies = new Map<string, { id: string; status?: string; threadId?: string | null }>();
  let sequence = 0;
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("idempotency-key") ?? `unkeyed-${++sequence}`;
    let reply = replies.get(key);
    const thread = String(url).endsWith("/threads");
    if (reply === undefined) {
      reply = thread ? { id: `thread_${++sequence}` } : { id: `run_${++sequence}`, status: "queued", threadId: null };
      replies.set(key, reply);
    }
    return new Response(JSON.stringify(reply), { status: thread ? 201 : 202 });
  });
  vi.stubGlobal("fetch", fetcher);
  let crons: ReturnType<typeof serveCrons>;
  crons = serveCrons({
    devStore, upstream, clock: () => Date.parse(AT), checkRun: true, runEvents: true, tokenDigest: "ab".repeat(32),
    project: () => ({ entries: [{ id: "greet" }] } as unknown as StudioProject),
    auth: bindThreadResourceAuth(auth, devStore, () => crons.store)
  });
  cleanups.push(() => crons.stop());
  const add = (threadId: string | null = null, newThread = false) => crons.store.create({
    threadId, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab",
    request: { entry: "greet", input: { name: PRIVATE_INPUT }, metadata: { team: "ops" }, preset: { id: "saved" },
      multitaskStrategy: "enqueue", durability: "sync", webhook: "https://hooks.example.com/done",
      webhookContext: { source: "cron" }, ...(newThread ? { newThread: true, onRunCompleted: "keep" } : {}) }
  });
  const call = async (method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}, authenticated = true) => {
    const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const req = Object.assign(Readable.from(text === "" ? [] : [Buffer.from(text)]), {
      headers, rawHeaders: Object.entries(headers).flatMap(([key, value]) => [key, value])
    }) as unknown as IncomingMessage;
    let answer: { status: number; body: any } | undefined;
    const context = {
      req, res: { headersSent: false, destroyed: false }, method, pathname, cors: {},
      ...(authenticated ? { principal: { kind: "user", id: "alice" } } : {}),
      sendJson: (status: number, result: unknown) => { answer = { status, body: result }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext;
    await crons.mount.handle(context);
    expect(answer).toBeDefined();
    return answer!;
  };
  return { crons, devStore, upstream, fetcher, add, call };
}

function requestOf(call: [string | URL | Request, RequestInit?]) {
  return { url: String(call[0]), method: call[1]?.method, headers: new Headers(call[1]?.headers), body: JSON.parse(String(call[1]?.body)) };
}

describe("cron chat turn input", () => {
  const input = { message: "Hello", history: [{ role: "assistant", content: "Earlier reply" }], chat: { turn: "turn-1", after: null } };
  const refusal = { status: 400, body: { error: {
    code: "invalid_request", details: { field: "input" },
    message: "A run input cannot carry a Studio chat turn: the chat routes build its history. " +
      "Send the message to POST /studio/v1/threads/{threadId}/chat/messages, with no history"
  } } };

  it.each(["/studio/v1/crons", "/studio/v1/threads/owned/crons"])("refuses a chat turn on POST %s without storing a cron", async route => {
    const f = await fixture();
    f.devStore.threads.create({ id: "owned", entryId: "greet", name: "t", metadata: {}, createdAt: AT, updatedAt: AT });
    expect(await f.call("POST", route, { entry: "greet", schedule: "@hourly", input })).toEqual(refusal);
    expect(await f.crons.store.list()).toEqual([]);
  });

  it("refuses a chat turn on PATCH without changing the cron", async () => {
    const f = await fixture();
    const cron = f.add();
    expect(await f.call("PATCH", `/studio/v1/crons/${cron.id}`, { input, paused: true })).toEqual(refusal);
    expect(await f.crons.store.get(cron.id)).toEqual(cron);
  });
});

describe("cron updates", () => {
  it("PATCH changes all supported fields without exposing input and keeps update authorization", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await fixture({ "runs:update": request => { asked.push(request); return { allow: true }; } });
    const cron = f.add();
    const response = await f.call("PATCH", `/studio/v1/crons/${cron.id}`, {
      paused: true, schedule: "@daily", timezone: "Europe/Berlin", input: null, metadata: { replacement: true }
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: cron.id, paused: true, schedule: "@daily", timezone: "Europe/Berlin", nextRunAt: null });
    expect(response.body).not.toHaveProperty("input");
    expect(response.body).not.toHaveProperty("request");
    expect(f.crons.store.get(cron.id)!.request).toEqual({ ...cron.request, input: null, metadata: { replacement: true } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ operationId: "updateCron", resource: "runs", action: "update", method: "PATCH" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("returns invalid_cron before mutation and cron_not_found for a valid update to an unknown id", async () => {
    const f = await fixture();
    const cron = f.add();
    for (const body of [null, [], {}, { paused: "yes" }, { metadata: [] }, { schedule: "@yearly", input: null }, { assistant_id: "greet" }]) {
      const refused = await f.call("PATCH", `/studio/v1/crons/${cron.id}`, body);
      expect(refused.status).toBe(400);
      expect(refused.body.error.code).toBe("invalid_cron");
      expect(f.crons.store.get(cron.id)).toEqual(cron);
    }
    expect(await f.call("PATCH", "/studio/v1/crons/missing", { input: null })).toMatchObject({ status: 404, body: { error: { code: "cron_not_found" } } });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("permissions to change or start a cron's run", () => {
  it.each([false, true])("an updater cannot replace the run request or start it without create permission (thread=%s)", async onThread => {
    const asked: ServeAuthRequest[] = [];
    const f = await fixture({ "*": request => {
      // The stored cron names a preset: reading it is its own decision, not one of the run's creation checks.
      if (request.resource === "assistants") return { allow: true };
      asked.push(request);
      return request.action === "update" ? { allow: true } : { allow: false, status: 403, reason: "Run creation denied." };
    } });
    f.devStore.threads.create({ id: "owned", entryId: "greet", name: "t", metadata: { owner: "alice" }, createdAt: AT, updatedAt: AT });
    const cron = f.add(onThread ? "owned" : null);
    const route = `/studio/v1/crons/${cron.id}`;
    for (const patch of [{ input: "replacement" }, { metadata: { replacement: true } }, { input: null, paused: true, schedule: "@daily" }]) {
      expect(await f.call("PATCH", route, patch)).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
      expect(f.crons.store.get(cron.id)).toEqual(cron);
    }
    expect((await f.call("POST", route + "/run")).status).toBe(403);
    expect(f.fetcher).not.toHaveBeenCalled();
    const creations = asked.filter(request => request.action !== "update");
    expect(creations).toHaveLength(4);
    for (const request of creations) {
      expect(request).toMatchObject({ resource: onThread ? "threads" : "runs", action: onThread ? "create_run" : "create" });
      if (onThread) expect(request.resourceContext).toMatchObject({ kind: "thread", state: "found", threadId: "owned", metadata: { owner: "alice" } });
    }
    const scheduled = await f.call("PATCH", route, { schedule: "*/5 * * * *" });
    expect(scheduled).toMatchObject({ status: 200, body: { nextRunAt: "2026-11-12T10:05:00.000Z" } });
    expect((await f.call("PATCH", route, { paused: true })).status).toBe(200);
    expect(f.crons.store.get(cron.id)!.request).toEqual(cron.request);
    await serveCronFire(f.upstream)({ cron: f.crons.store.get(cron.id)!, scheduledAt: AT, idempotencyKey: "scheduled-after-refusal" });
    expect(requestOf(f.fetcher.mock.calls[0]!).body).toEqual(cron.request);
  });

  it.each([
    ["a policy that also refuses unknown crons", false],
    ["a policy that lets unknown crons through to the handler", true]
  ] as const)("hides another thread's cron exactly like an unknown cron, with %s", async (_label, unknownAllowed) => {
    const f = await fixture({ "*": request => {
      const context = request.resourceContext;
      if (context?.kind === "thread") {
        return context.state === "found" && context.metadata.owner === "alice"
          ? { allow: true } : { allow: false, status: 404, reason: "No such cron for you." };
      }
      return unknownAllowed ? { allow: true } : { allow: false, status: 404, reason: "No such cron for you." };
    } });
    f.devStore.threads.create({ id: "other", entryId: "greet", name: "t", metadata: { owner: "bob" }, createdAt: AT, updatedAt: AT });
    const cron = f.add("other");
    const cases = [
      ["GET", "", undefined, "not_found"], ["DELETE", "", undefined, "not_found"],
      ["PATCH", "", { input: { name: "x" } }, "cron_not_found"], ["POST", "/run", {}, "cron_not_found"]
    ] as const;
    for (const [method, suffix, body, code] of cases) {
      const shape = (id: string) => ({ status: 404, body: { error: { code, message: studioCronNotFoundSentence(id), details: { cronId: id } } } });
      const hidden = await f.call(method, `/studio/v1/crons/${cron.id}${suffix}`, body);
      expect(hidden, `${method}${suffix} hidden`).toEqual(shape(cron.id));
      const unknown = await f.call(method, `/studio/v1/crons/missing${suffix}`, body);
      expect(unknown, `${method}${suffix} unknown`).toEqual(shape("missing"));
    }
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.crons.store.get(cron.id)).toEqual(cron);
  });

  it.each(["create", "create_run", "delete"] as const)("new-thread runs and request updates require threads:%s", async denied => {
    const asked: ServeAuthRequest[] = [];
    const f = await fixture({ "*": request => {
      asked.push(request);
      return request.resource === "threads" && request.action === denied
        ? { allow: false, status: 404, reason: "Thread action denied." } : { allow: true };
    } });
    const cron = f.crons.store.create({ threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"),
      createdBy: "sha256:abababababab", request: { entry: "greet", input: {}, newThread: true, onRunCompleted: "delete" } });
    for (const method of ["POST", "PATCH"]) {
      const response = await f.call(method, `/studio/v1/crons/${cron.id}${method === "POST" ? "/run" : ""}`, method === "POST" ? {} : { metadata: {} });
      // A refused thread action hides the cron: the answer is the unknown cron's, never the policy's text.
      expect(response).toEqual({ status: 404, body: { error: {
        code: "cron_not_found", message: studioCronNotFoundSentence(cron.id), details: { cronId: cron.id }
      } } });
    }
    expect(asked.filter(request => request.resource === "threads" && request.action === denied)).toHaveLength(2);
    expect(f.crons.store.get(cron.id)).toEqual(cron);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("refuses oversized input and invalid merged run metadata without exposing values", async () => {
    const f = await fixture();
    const cron = f.add();
    const route = `/studio/v1/crons/${cron.id}`;
    for (const body of [{ input: PRIVATE_INPUT.repeat(20_000) }, { metadata: { private: "x".repeat(200_001) } }, { timezone: "Mars/Olympus_Mons" }]) {
      const response = await f.call("PATCH", route, body);
      expect(response).toMatchObject({ status: 400, body: { error: { code: "invalid_cron" } } });
      expect(JSON.stringify(response)).not.toContain(PRIVATE_INPUT);
      expect(f.crons.store.get(cron.id)).toEqual(cron);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});

describe("run a cron now", () => {
  it("matches only the run path and accepts only POST", async () => {
    const f = await fixture();
    expect(isServeCronPath("/studio/v1/crons/cron_x/run")).toBe(true);
    for (const route of ["/studio/v1/crons//run", "/studio/v1/crons/cron_x/run/", "/studio/v1/crons/cron_x/run/extra"]) expect(isServeCronPath(route)).toBe(false);
    for (const method of ["GET", "PATCH", "DELETE", "PUT"]) expect((await f.call(method, "/studio/v1/crons/cron_x/run")).status).toBe(405);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("uses exactly the firing's background request, returns the Studio run and changes no scheduling state", async () => {
    const asked: ServeAuthRequest[] = [];
    const f = await fixture({ runs: request => { asked.push(request); return { allow: true }; } });
    const cron = f.add();
    const route = `/studio/v1/crons/${cron.id}/run`;
    const response = await f.call("POST", route, {});
    expect(response).toEqual({ status: 202, body: { id: "run_1", status: "queued", threadId: null } });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    const dispatch = requestOf(f.fetcher.mock.calls[0]!);
    expect(dispatch.url).toBe("http://127.0.0.1:9876/studio/v1/runs");
    expect(dispatch.method).toBe("POST");
    expect(dispatch.body).toEqual(cron.request);
    expect(Object.fromEntries(dispatch.headers.entries())).toMatchObject({
      authorization: `Bearer ${TOKEN}`, "content-type": "application/json", prefer: "respond-async", "x-omega-actor": "cron"
    });
    expect(dispatch.headers.get("idempotency-key")).toMatch(/^omega-cron-run\./);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ operationId: "runCron", resource: "runs", action: "update", method: "POST", pathname: route });
    expect(asked[1]).toMatchObject({ operationId: "runCron", resource: "runs", action: "create", method: "POST", pathname: route });
    expect(f.crons.store.get(cron.id)).toEqual(cron);
    expect(f.crons.store.firings(cron.id)).toEqual([]);
    await serveCronFire(f.upstream)({ cron, scheduledAt: AT, idempotencyKey: "scheduled-key" });
    const firing = requestOf(f.fetcher.mock.calls[1]!);
    expect(firing.body).toEqual(dispatch.body);
    expect(firing.url).toBe(dispatch.url);
    expect(firing.headers.get("idempotency-key")).toBe("scheduled-key");
  });

  it("is allowed while paused, namespaces caller keys by cron, and gives unkeyed calls fresh runs", async () => {
    const f = await fixture();
    const a = f.add();
    const b = f.add();
    const paused = f.crons.store.setPaused(a.id, true);
    const headers = { "idempotency-key": "k".repeat(255) };
    const first = await f.call("POST", `/studio/v1/crons/${a.id}/run`, undefined, headers);
    const replay = await f.call("POST", `/studio/v1/crons/${a.id}/run`, {}, headers);
    const other = await f.call("POST", `/studio/v1/crons/${b.id}/run`, {}, headers);
    expect(first.status).toBe(202);
    expect(replay).toEqual(first);
    expect(other.body.id).not.toBe(first.body.id);
    const unkeyed = await f.call("POST", `/studio/v1/crons/${a.id}/run`);
    expect((await f.call("POST", `/studio/v1/crons/${a.id}/run`)).body.id).not.toBe(unkeyed.body.id);
    const keys = f.fetcher.mock.calls.map(call => requestOf(call).headers.get("idempotency-key")!);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).not.toBe(headers["idempotency-key"]);
    expect(keys.every(key => /^[\x20-\x7e]{1,248}$/.test(key))).toBe(true);
    expect(new Set(keys).size).toBe(4);
    expect(f.crons.store.get(a.id)).toEqual(paused);
    expect(f.crons.store.firings(a.id)).toEqual([]);
  });

  it("uses the selected thread, or idempotently creates a fresh thread before the run", async () => {
    const f = await fixture();
    f.devStore.threads.create({ id: "thread/selected", entryId: "greet", name: "t", metadata: {}, createdAt: AT, updatedAt: AT });
    const selected = f.add("thread/selected");
    expect((await f.call("POST", `/studio/v1/crons/${selected.id}/run`)).status).toBe(202);
    expect(requestOf(f.fetcher.mock.calls[0]!).url).toBe("http://127.0.0.1:9876/studio/v1/threads/thread%2Fselected/runs");
    const fresh = f.add(null, true);
    const headers = { "idempotency-key": "manual-run" };
    const first = await f.call("POST", `/studio/v1/crons/${fresh.id}/run`, {}, headers);
    const replay = await f.call("POST", `/studio/v1/crons/${fresh.id}/run`, {}, headers);
    expect(replay).toEqual(first);
    const thread = requestOf(f.fetcher.mock.calls[1]!);
    const run = requestOf(f.fetcher.mock.calls[2]!);
    expect(thread).toMatchObject({ url: "http://127.0.0.1:9876/studio/v1/threads", method: "POST", body: { entryId: "greet" } });
    expect(run.url).toBe("http://127.0.0.1:9876/studio/v1/threads/thread_2/runs");
    expect(run.body).toEqual(selected.request);
    expect(thread.headers.get("idempotency-key")).toBe(`${run.headers.get("idempotency-key")}.thread`);
    expect(requestOf(f.fetcher.mock.calls[3]!).headers.get("idempotency-key")).toBe(thread.headers.get("idempotency-key"));
    expect(requestOf(f.fetcher.mock.calls[4]!).url).toBe(run.url);
    expect(f.crons.store.get(fresh.id)).toEqual(fresh);
    expect(f.crons.store.firings(fresh.id)).toEqual([]);
  });

  it("rejects invalid bodies and keys before any request, without echoing their values", async () => {
    const f = await fixture();
    const cron = f.add();
    const route = `/studio/v1/crons/${cron.id}/run`;
    for (const body of [null, [], true, 1, '"private-cron-input"', { input: PRIVATE_INPUT }, "{", " "]) {
      const refused = await f.call("POST", route, body);
      expect(refused).toMatchObject({ status: 400, body: { error: { code: "invalid_cron" } } });
      expect(JSON.stringify(refused)).not.toContain(PRIVATE_INPUT);
    }
    for (const key of ["", "x".repeat(256), "private-cron-input\n", "non-ascii-é"]) {
      const refused = await f.call("POST", route, {}, { "idempotency-key": key });
      expect(refused).toMatchObject({ status: 400, body: { error: { code: "invalid_cron" } } });
      expect(JSON.stringify(refused)).not.toContain(PRIVATE_INPUT);
    }
    expect(await f.call("POST", "/studio/v1/crons/missing/run")).toMatchObject({ status: 404, body: { error: { code: "cron_not_found" } } });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.crons.store.get(cron.id)).toEqual(cron);
  });

  it.each([403, 404] as const)("honors a %s auth refusal before reading the request or starting a run", async status => {
    const f = await fixture({ "runs:update": () => ({ allow: false, status, reason: "Run access denied." }) });
    const cron = f.add();
    const response = await f.call("POST", `/studio/v1/crons/${cron.id}/run`, "{");
    // A 403 keeps the policy's answer; a 404 hides the cron, so it answers exactly as an unknown cron does.
    expect(response).toEqual(status === 403
      ? { status, body: { error: { code: "forbidden", message: "Run access denied." } } }
      : { status, body: { error: { code: "cron_not_found", message: studioCronNotFoundSentence(cron.id), details: { cronId: cron.id } } } });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect((await f.call("POST", `/studio/v1/crons/${cron.id}/run`, {}, {}, false)).status).toBe(403);
  });

  it("resolves the thread for runCron and refuses malformed auth paths without invoking policy", async () => {
    const asked: ServeAuthRequest[] = [];
    const auth: ServeAuthHandlers = { "runs:update": request => {
      asked.push(request);
      return { allow: false, status: 403, reason: "No runs on this thread." };
    } };
    const f = await fixture(auth);
    f.devStore.threads.create({ id: "owned", entryId: "greet", name: "t", metadata: { owner: "bob" }, createdAt: AT, updatedAt: AT });
    const cron = f.add("owned");
    const route = `/studio/v1/crons/${cron.id}/run`;
    expect((await f.call("POST", route)).status).toBe(403);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.resourceContext).toEqual({ kind: "thread", state: "found", threadId: "owned", metadata: { owner: "bob" } });
    const bound = bindThreadResourceAuth(auth, f.devStore, () => f.crons.store)!;
    for (const [method, pathname] of [
      ["GET", route], ["POST", route + "/extra"], ["POST", route.replace("/run", "/other")],
      ["POST", "/studio/v1/crons//run"], ["POST", "/studio/v1/crons/%/run"], ["POST", `/studio/v1/crons/${cron.id}`]
    ]) {
      expect(await bound["*"]!({ ...asked[0]!, method: method!, pathname: pathname! })).toMatchObject({ allow: false, status: 403 });
    }
    expect(asked).toHaveLength(1);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([409, 503])("preserves an upstream %s and code without retrying or exposing input or tokens", async status => {
    const f = await fixture();
    const cron = f.add();
    f.fetcher.mockResolvedValue(new Response(JSON.stringify({ error: {
      code: "run_unavailable", message: `${PRIVATE_INPUT} ${TOKEN}`, details: { input: PRIVATE_INPUT }
    } }), { status }));
    const response = await f.call("POST", `/studio/v1/crons/${cron.id}/run`);
    expect(response).toMatchObject({ status, body: { error: { code: "run_unavailable" } } });
    expect(JSON.stringify(response)).not.toContain(PRIVATE_INPUT);
    expect(JSON.stringify(response)).not.toContain(TOKEN);
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(f.crons.store.get(cron.id)).toEqual(cron);
    expect(f.crons.store.firings(cron.id)).toEqual([]);
  });

  it("refuses to run now a cron that deletes each run's fresh thread, after authorization and before any request", async () => {
    const f = await fixture();
    const cron = f.crons.store.create({ threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"),
      createdBy: "sha256:abababababab", request: { entry: "greet", input: { name: PRIVATE_INPUT }, newThread: true, onRunCompleted: "delete" } });
    const response = await f.call("POST", `/studio/v1/crons/${cron.id}/run`, {}, { "idempotency-key": "delete-policy" });
    expect(response).toMatchObject({ status: 409, body: { error: { code: "cron_run_unavailable" } } });
    expect(JSON.stringify(response)).not.toContain(PRIVATE_INPUT);
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.crons.store.get(cron.id)).toEqual(cron);
    expect(f.crons.store.firings(cron.id)).toEqual([]);
  });

  it("answers a key reused after an input change with Studio's idempotency conflict, never a second run or the values", async () => {
    const f = await fixture();
    const cron = f.add();
    const headers = { "idempotency-key": "retry-across-update" };
    const first = await f.call("POST", `/studio/v1/crons/${cron.id}/run`, {}, headers);
    expect(first.status).toBe(202);
    expect((await f.call("PATCH", `/studio/v1/crons/${cron.id}`, { input: { name: "changed" } })).status).toBe(200);
    f.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: {
      code: "idempotency_conflict", message: `${PRIVATE_INPUT} changed`
    } }), { status: 422 }));
    const again = await f.call("POST", `/studio/v1/crons/${cron.id}/run`, {}, headers);
    expect(again).toMatchObject({ status: 422, body: { error: { code: "idempotency_conflict" } } });
    expect(JSON.stringify(again)).not.toContain(PRIVATE_INPUT);
    const keys = f.fetcher.mock.calls.map(call => requestOf(call).headers.get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("stops after thread creation refuses and sanitizes transport errors", async () => {
    const f = await fixture();
    const cron = f.add(null, true);
    f.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "thread_limit", message: PRIVATE_INPUT } }), { status: 409 }));
    expect(await f.call("POST", `/studio/v1/crons/${cron.id}/run`)).toMatchObject({ status: 409, body: { error: { code: "thread_limit" } } });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    f.fetcher.mockRejectedValueOnce(new Error(`${PRIVATE_INPUT} ${TOKEN}`));
    const failed = await f.call("POST", `/studio/v1/crons/${cron.id}/run`);
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed)).not.toContain(PRIVATE_INPUT);
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });
});
