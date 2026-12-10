import { createServer } from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { a2aPushScopeStats } from "./a2a.js";

// Mount-level loopback fixture: a fake Studio upstream behind the real front server. No provider or model is involved.
const TOKEN = Buffer.alloc(32, 3).toString("base64url");
const PRIVATE = Buffer.alloc(32, 4).toString("base64url");
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const v1Message = { role: "ROLE_USER", messageId: "m1", parts: [{ text: "Ada" }] };
const hook = "https://hooks.example/a2a";
// The eight push config methods (v1 and legacy names) with valid parameters for one task.
const pushCalls = (taskId: string): Array<readonly [string, Record<string, unknown>]> => [
  ["CreateTaskPushNotificationConfig", { taskId, url: hook }],
  ["GetTaskPushNotificationConfig", { taskId, id: "config-1" }],
  ["ListTaskPushNotificationConfigs", { taskId }],
  ["DeleteTaskPushNotificationConfig", { taskId, id: "config-1" }],
  ["tasks/pushNotificationConfig/set", { taskId, pushNotificationConfig: { id: "config-1", url: hook } }],
  ["tasks/pushNotificationConfig/get", { id: taskId, pushNotificationConfigId: "config-1" }],
  ["tasks/pushNotificationConfig/list", { id: taskId }],
  ["tasks/pushNotificationConfig/delete", { id: taskId, pushNotificationConfigId: "config-1" }]
];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const entries: Record<string, { label: string; description?: string; status: string; runnable: boolean }> = {
  greet: { label: "Greet", description: "Greets people", status: "ready", runnable: true },
  down: { label: "Down", status: "failed", runnable: false }
};
const presets: Record<string, { entryId: string; name: string; description: string | null }> = {
  preset_a: { entryId: "greet", name: "Formal greeter", description: "Greets formally" },
  preset_b: { entryId: "greet", name: "Casual greeter", description: null },
  preset_down: { entryId: "down", name: "Broken", description: null }
};

async function serve(auth: ServeAuthHandlers = {}) {
  // Each preset's incarnation id; a test sets one to stand for a preset created again under a deleted id.
  const incarnations: Record<string, string> = {};
  const incarnationOf = (id: string) => incarnations[id] ?? `incarnation-${id}`;
  const seen: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  const runs = new Map<string, Record<string, unknown>>();
  const threads = new Map<string, string>();
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const pathname = req.url ?? "/";
      const body = text ? JSON.parse(text) as Record<string, unknown> : null;
      seen.push({ method: req.method ?? "GET", path: pathname, body });
      const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const entry = /^\/studio\/v1\/entries\/([^/]+)$/.exec(pathname)?.[1];
      if (entry !== undefined) {
        const row = Object.hasOwn(entries, entry) ? entries[entry]! : undefined;
        if (!row) return reply(404, { error: { code: "entry_not_found", message: PRIVATE } });
        return reply(200, { id: entry, ...row, kind: "workflow", source: { module: "fixture.ts", export: "workflow" },
          loadError: null, default: true, fingerprint: null });
      }
      const preset = /^\/studio\/v1\/presets\/([^/]+)$/.exec(pathname)?.[1];
      if (preset !== undefined) {
        const row = Object.hasOwn(presets, preset) ? presets[preset]! : undefined;
        if (!row) return reply(404, { error: { code: "preset_not_found", message: PRIVATE } });
        return reply(200, { id: preset, ...row, activeVersion: 1, latestVersion: 1, default: false, createdAt: "2026-11-16T00:00:00Z",
          updatedAt: "2026-11-16T00:00:00Z", versions: [], incarnation: incarnationOf(preset) });
      }
      if (pathname === "/studio/v1/threads" && req.method === "POST") {
        const id = `thread-${threads.size + 1}`;
        threads.set(id, String(body?.entryId));
        return reply(201, { id, entryId: body?.entryId, name: "", metadata: {}, status: "idle", runs: [], runCount: 0,
          lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" });
      }
      const onThread = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(pathname)?.[1];
      if (onThread !== undefined && req.method === "POST") {
        const id = `run-${runs.size + 1}`;
        const named = body?.preset as { id: string } | undefined;
        const view = { id, entryId: threads.get(onThread), threadId: onThread, status: "running", output: null,
          ...(named ? { preset: { id: named.id, name: presets[named.id]?.name ?? "", version: 1 }, presetIncarnation: incarnationOf(named.id) } : {}) };
        runs.set(id, view);
        return reply(202, view);
      }
      const run = /^\/studio\/v1\/runs\/([^/]+)(\/join)?$/.exec(pathname);
      if (run && runs.has(run[1]!)) {
        const view = runs.get(run[1]!)!;
        if (run[2]) { Object.assign(view, { status: "succeeded", output: { greeting: "Hello, Ada" } }); }
        return reply(200, view);
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = {
    decide: () => ({ kind: "cross", origin: "https://allowed.example" }),
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); }
  } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, origins, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const at = (id: string) => `http://127.0.0.1:${front.port}/a2a/${id}`;
  const rpc = (id: string, method: string, params: unknown) => fetch(at(id), {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const card = (id: string) => fetch(`${at(id)}/.well-known/agent-card.json`, { headers });
  const sendTo = (id: string, params: unknown = { message: v1Message }) => rpc(id, "SendMessage", params);
  const runPosts = () => seen.filter((call) => call.method === "POST" && /\/runs$/.test(call.path));
  return { seen, rpc, card, sendTo, runPosts, incarnations, at, front };
}

describe("A2A assistants (run presets) on /a2a/{id}", () => {
  it("serves a preset card with the preset name and its own endpoint", async () => {
    const f = await serve();
    const response = await f.card("preset_a");
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card.name).toBe("Formal greeter");
    expect(card.description).toBe("Greets formally");
    expect(card.url).toMatch(/\/a2a\/preset_a$/);
    expect(card.skills[0].id).toBe("preset_a");
    // Push callbacks are refused on a preset route, so its card does not offer them.
    expect(card.capabilities.pushNotifications).toBe(false);
    // A preset without a description takes its entry's.
    expect((await (await f.card("preset_b")).json()).description).toBe("Greets people");
  });

  it("runs SendMessage with the preset on the preset's entry; the entry route sends no preset", async () => {
    const f = await serve();
    const sent = await (await f.sendTo("preset_a")).json();
    expect(sent.result.task.status.state).toBe("TASK_STATE_COMPLETED");
    const [post] = f.runPosts();
    expect(post!.path).toBe("/studio/v1/threads/thread-1/runs");
    expect(post!.body).toMatchObject({ entry: "greet", preset: { id: "preset_a" } });
    expect(f.seen.find((call) => call.path === "/studio/v1/threads")!.body).toMatchObject({ entryId: "greet" });
    await f.sendTo("greet");
    expect(Object.hasOwn(f.runPosts()[1]!.body!, "preset")).toBe(false);
  });

  it("answers GetTask for a preset task only on that preset route among the entry's assistants", async () => {
    const f = await serve();
    const id = (await (await f.sendTo("preset_a")).json()).result.task.id as string;
    const get = async (route: string) => (await f.rpc(route, "GetTask", { id })).json();
    expect((await get("preset_a")).result.id).toBe(id);
    // Another assistant of the same entry cannot read it. The entry route keeps its own behaviour: a run of the entry
    // may carry the entry's default preset, so that route applies no preset check.
    const body = await get("preset_b");
    expect(body.result).toBeUndefined();
    expect(body.error.code).toBe(-32001);
    // A task of the entry route is not visible through a preset route either.
    const plain = (await (await f.sendTo("greet")).json()).result.task.id as string;
    expect((await (await f.rpc("preset_a", "GetTask", { id: plain })).json()).error.code).toBe(-32001);
    expect((await (await f.rpc("greet", "GetTask", { id: plain })).json()).result.id).toBe(plain);
  });

  it("answers a task of a replaced preset as unknown: the preset behind the route id is not the one the task ran with", async () => {
    const f = await serve();
    const id = (await (await f.sendTo("preset_a")).json()).result.task.id as string;
    expect((await (await f.rpc("preset_a", "GetTask", { id })).json()).result.id).toBe(id);
    f.incarnations.preset_a = "incarnation-created-again";
    const body = await (await f.rpc("preset_a", "GetTask", { id })).json();
    expect(body.result).toBeUndefined();
    expect(body.error.code).toBe(-32001);
    expect(JSON.stringify(body)).not.toContain("incarnation");
  });

  it("does not cancel or continue a task through another assistant's route", async () => {
    const f = await serve();
    const id = (await (await f.sendTo("preset_a", { message: v1Message, configuration: { returnImmediately: true } })).json()).result.task.id as string;
    expect((await (await f.rpc("preset_b", "CancelTask", { id })).json()).error.code).toBe(-32001);
    const again = await (await f.sendTo("preset_b", { message: { ...v1Message, taskId: id } })).json();
    expect(again.error.code).toBe(-32001);
    expect(f.seen.some((call) => /\/cancel$|\/resume$/.test(call.path))).toBe(false);
  });

  it("refuses a preset whose entry is not ready with 409", async () => {
    const f = await serve();
    const response = await f.sendTo("preset_down");
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toBe("Entry is unavailable");
    expect(f.runPosts()).toEqual([]);
  });

  it("answers a denied preset exactly as an unknown id", async () => {
    const f = await serve({ "assistants:read": () => ({ allow: false, status: 403, reason: "hidden" }) });
    const cardOf = (id: string) => f.card(id);
    for (const call of [(id: string) => f.sendTo(id), cardOf, (id: string) => f.rpc(id, "GetTask", { id: "run-1" })]) {
      const denied = await call("preset_a"), unknown = await call("preset_zzz");
      expect(denied.status).toBe(call === cardOf ? 404 : 200);
      expect({ status: denied.status, body: await denied.text() }).toEqual({ status: unknown.status, body: await unknown.text() });
    }
    expect(f.runPosts()).toEqual([]);
  });

  it("does not start a run with a push callback on a preset route", async () => {
    const f = await serve();
    const response = await f.sendTo("preset_a", { message: v1Message,
      configuration: { taskPushNotificationConfig: { url: "https://hooks.example/a2a" } } });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.error.code).toBe(-32003);
    expect(body.result).toBeUndefined();
    expect(f.runPosts()).toEqual([]);
  });

  // A2A 1.0 §3.3.4: the preset card sets capabilities.pushNotifications to false, so every push config method answers
  // PushNotificationNotSupportedError, for a task of that preset and for an unknown task id alike.
  it("answers every push config method on a preset route with -32003 and stores nothing", async () => {
    const f = await serve();
    const id = (await (await f.sendTo("preset_a")).json()).result.task.id as string;
    const before = f.seen.length;
    for (const taskId of [id, "run-404"]) {
      for (const [method, params] of pushCalls(taskId)) {
        const response = await f.rpc("preset_a", method, params);
        const body = await response.json();
        expect({ method, taskId, status: response.status, error: body.error })
          .toEqual({ method, taskId, status: 200, error: { code: -32003, message: "Push notifications are not supported",
            // A2A 1.0 §9.5: the v1 names carry ErrorInfo in error.data; the 0.3 names keep no data.
            ...(method.includes("/") ? {} : { data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "PUSH_NOTIFICATION_NOT_SUPPORTED", domain: "a2a-protocol.org" }] }) } });
        expect(body.result).toBeUndefined();
      }
    }
    // Parameter validation still answers first.
    const bad = await f.rpc("preset_a", "CreateTaskPushNotificationConfig", {});
    expect(bad.status).toBe(200);
    expect((await bad.json()).error.code).toBe(-32602);
    // Only reads reached Studio, no change watch opened and no config scope is left.
    expect(f.seen.slice(before).every((call) => call.method === "GET")).toBe(true);
    expect(f.seen.some((call) => call.path.startsWith("/studio/v1/changes"))).toBe(false);
    expect(a2aPushScopeStats(f.front.server)).toEqual({ scopes: 0, watchers: 0 });
    // The entry route keeps push config for the same task.
    expect((await (await f.rpc("greet", "ListTaskPushNotificationConfigs", { taskId: id })).json()).result)
      .toEqual({ configs: [], nextPageToken: "" });
  });

  it("REST pushNotificationConfigs on a preset route answers 400 PUSH_NOTIFICATION_NOT_SUPPORTED", async () => {
    const f = await serve();
    const id = (await (await f.sendTo("preset_a")).json()).result.task.id as string;
    const collection = `${f.at("preset_a")}/v1/tasks/${id}/pushNotificationConfigs`;
    for (const [verb, url, body] of [["POST", collection, { url: hook }], ["GET", collection, undefined],
      ["GET", `${collection}/config-1`, undefined], ["DELETE", `${collection}/config-1`, undefined]] as const) {
      const response = await fetch(url, { method: verb, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      expect({ verb, url, status: response.status, body: await response.json() }).toEqual({ verb, url, status: 400, body: { error: {
        code: 400, status: "FAILED_PRECONDITION", message: "Push notifications are not supported",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "PUSH_NOTIFICATION_NOT_SUPPORTED", domain: "a2a-protocol.org" }]
      } } });
    }
    expect(a2aPushScopeStats(f.front.server)).toEqual({ scopes: 0, watchers: 0 });
  });

  // §3.3.2: a refused preset read must not reveal that the assistant exists, so it answers as an unknown id would.
  it("a denied or unknown assistant id answers push config methods as task not found", async () => {
    let allowed = true;
    const f = await serve({ "assistants:read": () => allowed ? { allow: true } : { allow: false, status: 403, reason: "hidden" } });
    const id = (await (await f.sendTo("preset_a")).json()).result.task.id as string;
    // While the preset read is allowed, the route is the assistant's and answers -32003.
    expect((await (await f.rpc("preset_a", "ListTaskPushNotificationConfigs", { taskId: id })).json()).error.code).toBe(-32003);
    allowed = false;
    for (const [method, params] of pushCalls(id)) {
      const denied = await f.rpc("preset_a", method, params), unknown = await f.rpc("preset_zzz", method, params);
      const text = await denied.text();
      expect({ method, status: denied.status, code: JSON.parse(text).error.code }).toEqual({ method, status: 200, code: -32001 });
      expect({ method, status: denied.status, body: text }).toEqual({ method, status: unknown.status, body: await unknown.text() });
    }
    expect(a2aPushScopeStats(f.front.server)).toEqual({ scopes: 0, watchers: 0 });
  });
});
