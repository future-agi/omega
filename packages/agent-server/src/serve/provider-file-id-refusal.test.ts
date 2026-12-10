// A request that carries a providerFileId is refused with 400 provider_file_id_not_allowed before any provider call, on the
// LangGraph wire, the Studio run routes behind it, cron create/update/firing, omega dev's cron routes and a custom mount that
// dispatches a run. A real startAgentServer runs a project whose model appends one line to calls.log per provider call, so
// "zero provider calls" is read from the file. A part with base64 data or a URL still runs.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { StudioDevStore, type StudioProject } from "@omega/studio";
import { parseStudioCronSchedule } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveCronFire, serveCrons } from "./crons.js";
import { serveDevRoutes, type ServeDevRoutes } from "./dev-routes.js";
import type { ServeMountContext } from "./mounts/types.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-provider-file-id-token-000000000000000";
const CODE = "provider_file_id_not_allowed";
const MESSAGE = "Content parts from a request cannot carry providerFileId.";
const FILE_ID = "file_011CNha8iCJcU1wXNR6q4V8w";
const AT = "2026-11-12T10:00:30.000Z";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** Every placement a caller can use: a content part, history, a tool result, a resume value, metadata; both spellings. */
const PLACEMENTS: ReadonlyArray<readonly [string, unknown]> = [
  ["a content part", { name: "Ada", content: [{ type: "file", providerFileId: FILE_ID }] }],
  ["a snake_case part", { name: "Ada", content: [{ type: "file", provider_file_id: FILE_ID }] }],
  ["a history message", { name: "Ada", history: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image", mediaType: "image/png", providerFileId: FILE_ID }] }] }],
  ["a tool result", { name: "Ada", history: [{ role: "tool", toolCallId: "c1", content: [{ type: "tool_result", result: { parts: [{ type: "file", providerFileId: FILE_ID }] } }] }] }],
  ["a resume value", { name: "Ada", resume: { answers: [{ value: { type: "file", providerFileId: FILE_ID } }] } }]
];
/** What an allowed part looks like: base64 data or a URL. */
const CLEAN = { name: "Ada", content: [{ type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" }, { type: "file", url: "https://files.example/a.pdf" }] };

interface Served {
  readonly url: string;
  readonly dir: string;
  readonly call: (method: string, route: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any; text: string }>;
  readonly providerCalls: () => Promise<number>;
}

const entrySource = (log: string) => `import { appendFileSync } from "node:fs";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "pfid-counter", respond: () => { appendFileSync(${JSON.stringify(log)}, "call\\n"); return "Hello"; } });
export const greeter = agent({ id: "greeter", name: "Greeter", model: "pfid-counter", instructions: "Greet.", memory: false });
export const workflow = defineWorkflow({ id: "greet", name: "Greet", steps: [inputStep("input"), agentStep("greeter", greeter), outputStep("final")] });
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`;
// The custom route forwards a body to the server's own run route, as an app's handler would.
const ROUTES = `export async function dispatch(req) {
  const answer = await fetch(globalThis.__pfidServer + "/studio/v1/runs", { method: "POST",
    headers: { authorization: "Bearer " + globalThis.__pfidToken, "content-type": "application/json" }, body: await req.text() });
  return new Response(await answer.text(), { status: answer.status, headers: { "content-type": "application/json" } });
}
`;

async function serve(): Promise<Served> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "provider-file-id-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "entries"));
  await writeFile(path.join(dir, "entries", "greet.ts"), entrySource(path.join(dir, "calls.log")));
  await writeFile(path.join(dir, "routes.mjs"), ROUTES);
  await writeFile(path.join(dir, "calls.log"), "");
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    http: { routes: [{ method: "POST", path: "/custom/dispatch", module: "./routes.mjs", export: "dispatch", authorize: { method: "POST", path: "/studio/v1/runs" } }], middleware: [] }
  }));
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env } });
  cleanups.push(() => server.close());
  (globalThis as Record<string, unknown>).__pfidServer = server.url;
  (globalThis as Record<string, unknown>).__pfidToken = TOKEN;
  cleanups.push(() => { delete (globalThis as Record<string, unknown>).__pfidServer; delete (globalThis as Record<string, unknown>).__pfidToken; });
  return {
    url: server.url, dir,
    call: async (method, route, body, headers = {}) => {
      const response = await fetch(server.url + route, {
        method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
      });
      const text = await response.text();
      let json: any;
      try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
      return { status: response.status, json, text };
    },
    providerCalls: async () => (await readFile(path.join(dir, "calls.log"), "utf8")).split("\n").filter(line => line === "call").length
  };
}

function expectRefused(answer: { status: number; json: any; text: string }, label: string): void {
  expect(answer.status, `${label}: ${answer.text}`).toBe(400);
  expect(answer.json?.error?.code, label).toBe(CODE);
  expect(answer.json?.error?.message, label).toBe(MESSAGE);
  expect(answer.text, label).not.toContain(FILE_ID);
}

/** The wire's error body is LangGraph's fixed `{detail}` for the status: 400 and no echo of the id. */
function expectWireRefused(answer: { status: number; json: any; text: string }, label: string): void {
  expect(answer.status, `${label}: ${answer.text}`).toBe(400);
  expect(answer.json, label).toEqual({ detail: "Bad Request" });
  expect(answer.text, label).not.toContain(FILE_ID);
}

describe("LangGraph wire runs", () => {
  it.each(PLACEMENTS)("refuses %s on a thread run, wait and stream with no provider call and no thread created", async (label, input) => {
    const s = await serve();
    for (const route of ["runs", "runs/wait", "runs/stream"]) {
      const threadId = `lg-${route.replace("/", "-")}`;
      const body = { assistant_id: "greet", input, if_not_exists: "create", stream_mode: ["values"] };
      expectWireRefused(await s.call("POST", `/threads/${threadId}/${route}`, body), `${label} ${route}`);
      expect((await s.call("GET", `/threads/${threadId}`)).status, `${label} ${route} thread`).toBe(404);
    }
    expect(await s.providerCalls()).toBe(0);
  });

  it("refuses a part in the run metadata", async () => {
    const s = await serve();
    const body = { assistant_id: "greet", input: { name: "Ada" }, metadata: { attachment: { providerFileId: FILE_ID } }, if_not_exists: "create" };
    expectWireRefused(await s.call("POST", "/threads/lg-meta/runs/wait", body), "metadata");
    expect((await s.call("GET", "/threads/lg-meta")).status).toBe(404);
    expect(await s.providerCalls()).toBe(0);
  });

  it("refuses a part on an existing thread and leaves the thread's runs unchanged", async () => {
    const s = await serve();
    const first = await s.call("POST", "/threads/lg-keep/runs/wait", { assistant_id: "greet", input: CLEAN, if_not_exists: "create" });
    expect(first.status, first.text).toBe(200);
    const before = await s.providerCalls();
    expect(before).toBeGreaterThan(0);
    const runsBefore = (await s.call("GET", "/threads/lg-keep/runs")).json;
    expectWireRefused(await s.call("POST", "/threads/lg-keep/runs/wait", { assistant_id: "greet", input: PLACEMENTS[0]![1] }), "existing thread");
    expect(await s.providerCalls()).toBe(before);
    expect((await s.call("GET", "/threads/lg-keep/runs")).json).toEqual(runsBefore);
  });

  it("does not refuse a part with base64 data or a URL", async () => {
    const s = await serve();
    const answer = await s.call("POST", "/threads/lg-clean/runs/wait", { assistant_id: "greet", input: CLEAN, if_not_exists: "create" });
    expect(answer.status, answer.text).toBe(200);
    expect(await s.providerCalls()).toBeGreaterThan(0);
  });
});

describe("Studio run routes behind the wire", () => {
  it.each(PLACEMENTS)("refuses %s on stateless, streamed, thread, batch and chat-less starts", async (label, input) => {
    const s = await serve();
    const body = { entry: "greet", input };
    const thread = await s.call("POST", "/studio/v1/threads", { entryId: "greet" });
    expect(thread.status, thread.text).toBeLessThan(300);
    const t = encodeURIComponent(thread.json.id);
    expectRefused(await s.call("POST", "/studio/v1/runs", body), `${label} runs`);
    expectRefused(await s.call("POST", "/studio/v1/runs", { ...body, metadata: { m: { provider_file_id: FILE_ID } }, input: { name: "Ada" } }), `${label} metadata`);
    expectRefused(await s.call("POST", "/studio/v1/runs/stream", body), `${label} stream`);
    expectRefused(await s.call("POST", `/studio/v1/threads/${t}/runs`, body), `${label} thread run`);
    expectRefused(await s.call("POST", `/studio/v1/threads/${t}/runs/stream`, body), `${label} thread stream`);
    expectRefused(await s.call("POST", "/studio/v1/runs/batch", { runs: [{ entry: "greet", input: { name: "ok" } }, body] }), `${label} batch`);
    expect(await s.providerCalls()).toBe(0);
    // Nothing was recorded: the batch's clean first item did not start either.
    expect((await s.call("GET", `/studio/v1/threads/${t}/runs`)).json?.runs ?? []).toEqual([]);
    expect((await s.call("GET", "/studio/v1/runs")).json?.runs ?? []).toEqual([]);
  });

  it("refuses a part in a resume and a continue of a finished run, with no further provider call", async () => {
    const s = await serve();
    const started = await s.call("POST", "/studio/v1/runs", { entry: "greet", input: CLEAN });
    expect(started.status, started.text).toBeLessThan(300);
    const runId = started.json.id as string;
    for (let i = 0; i < 200 && (await s.call("GET", `/studio/v1/runs/${runId}`)).json?.status !== "succeeded"; i++) await new Promise(r => setTimeout(r, 50));
    const before = await s.providerCalls();
    expect(before).toBeGreaterThan(0);
    for (const action of ["resume", "continue"]) {
      for (const [label, value] of PLACEMENTS) {
        const body = action === "resume" ? { value, answers: [{ value }] } : { input: value };
        expectRefused(await s.call("POST", `/studio/v1/runs/${runId}/${action}`, body), `${action} ${label}`);
      }
    }
    expect(await s.providerCalls()).toBe(before);
  });
});

describe("a custom mount that dispatches a run", () => {
  it("refuses a part the route forwards and starts a clean one", async () => {
    const s = await serve();
    for (const [label, input] of PLACEMENTS) {
      expectRefused(await s.call("POST", "/custom/dispatch", { entry: "greet", input }), `custom ${label}`);
    }
    expect(await s.providerCalls()).toBe(0);
    const clean = await s.call("POST", "/custom/dispatch", { entry: "greet", input: CLEAN });
    expect(clean.status, clean.text).toBeLessThan(300);
  });
});

describe("serve crons", () => {
  const CRON = { schedule: "* * * * *", entry: "greet" };

  it.each(PLACEMENTS)("refuses %s on create and update and stores nothing", async (label, input) => {
    const s = await serve();
    expectRefused(await s.call("POST", "/studio/v1/crons", { ...CRON, input }), `${label} create`);
    expectRefused(await s.call("POST", "/studio/v1/crons", { ...CRON, input: { name: "a" }, metadata: { x: [{ providerFileId: FILE_ID }] } }), `${label} create metadata`);
    expect((await s.call("GET", "/studio/v1/crons")).json.crons).toEqual([]);
    const created = await s.call("POST", "/studio/v1/crons", { ...CRON, input: CLEAN });
    expect(created.status, created.text).toBe(201);
    const id = created.json.id as string;
    expectRefused(await s.call("PATCH", `/studio/v1/crons/${id}`, { input }), `${label} update`);
    expectRefused(await s.call("PATCH", `/studio/v1/crons/${id}`, { metadata: { a: { provider_file_id: FILE_ID } } }), `${label} update metadata`);
    expect((await s.call("GET", "/studio/v1/crons")).json.crons).toEqual([created.json]);
    expect(await s.providerCalls()).toBe(0);
  });

  it("refuses a newThread cron with a part before creating a thread", async () => {
    const s = await serve();
    expectRefused(await s.call("POST", "/studio/v1/crons", { schedule: "* * * * *", entry: "greet", newThread: true, input: PLACEMENTS[0]![1] }), "newThread");
    expect((await s.call("GET", "/studio/v1/threads")).json.threads ?? []).toEqual([]);
    expect(await s.providerCalls()).toBe(0);
  });
});

/** A cron row stored directly, firing against a counting loopback upstream: nothing may reach it. */
async function storedFixture() {
  const dir = await mkdtemp(path.join(SCRATCH, "provider-file-id-cron-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const upstream = { host: "127.0.0.1", port: 9876, token: TOKEN };
  const fetcher = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(String(url).endsWith("/threads") ? { id: "thread_1" } : { id: "run_1", status: "queued" }),
    { status: String(url).endsWith("/threads") ? 201 : 202 }));
  vi.stubGlobal("fetch", fetcher);
  const crons = serveCrons({
    devStore, upstream, clock: () => Date.parse(AT), checkRun: true, runEvents: true, tokenDigest: "ab".repeat(32),
    project: () => ({ entries: [{ id: "greet" }] } as unknown as StudioProject)
  });
  cleanups.push(() => crons.stop());
  // The store refuses a request that carries an id, so the row is made clean and its request is replaced in the database
  // directly, as a value saved by an earlier version would be.
  const raw = new DatabaseSync(path.join(dir, "studio.sqlite"));
  cleanups.push(() => raw.close());
  const add = (request: Record<string, unknown>) => {
    const made = crons.store.create({
      threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("@hourly"), createdBy: "sha256:abababababab", request: { entry: "greet", ...("newThread" in request ? { newThread: true, onRunCompleted: "keep" } : {}) } as never
    });
    raw.prepare("UPDATE studio_crons SET request_json = ? WHERE id = ?").run(JSON.stringify({ entry: "greet", ...request }), made.id);
    return crons.store.get(made.id)!;
  };
  const call = async (method: string, pathname: string) => {
    const req = Object.assign(Readable.from([]), { headers: {}, rawHeaders: [] }) as unknown as IncomingMessage;
    let answer: { status: number; body: any } | undefined;
    const context = {
      req, res: { headersSent: false, destroyed: false }, method, pathname, cors: {}, principal: { kind: "user", id: "alice" },
      sendJson: (status: number, result: unknown) => { answer = { status, body: result }; },
      sendError: (status: number, code: string, message: string) => { answer = { status, body: { error: { code, message } } }; }
    } as unknown as ServeMountContext;
    await crons.mount.handle(context);
    expect(answer).toBeDefined();
    return answer!;
  };
  return { crons, fetcher, upstream, add, call };
}

describe("a stored cron whose request carries a providerFileId", () => {
  it.each(PLACEMENTS)("is skipped with the refusal code when %s fires, and nothing starts", async (label, input) => {
    const f = await storedFixture();
    for (const newThread of [false, true]) {
      const cron = f.add({ input, ...(newThread ? { newThread: true, onRunCompleted: "keep" } : {}) });
      const result = await serveCronFire(f.upstream, f.crons.store)({ cron, scheduledAt: AT, idempotencyKey: `k-${label}-${newThread}` });
      expect(result, `${label} newThread=${newThread}`).toEqual({ skipped: CODE });
    }
    expect(f.fetcher, "no run and no thread is created").not.toHaveBeenCalled();
  });

  it("is refused on a manual run with the code and message", async () => {
    const f = await storedFixture();
    const bad = f.add({ input: { name: "Ada" }, metadata: { m: { providerFileId: FILE_ID } } });
    const answer = await f.call("POST", `/studio/v1/crons/${bad.id}/run`);
    // The manual route words its own sentence; the status and the code are the refusal's.
    expect(answer.status).toBe(400);
    expect(answer.body.error.code).toBe(CODE);
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("starts a stored cron with a base64 or URL part as before", async () => {
    const f = await storedFixture();
    const cron = f.add({ input: CLEAN });
    const result = await serveCronFire(f.upstream, f.crons.store)({ cron, scheduledAt: AT, idempotencyKey: "clean" });
    expect(result).toEqual({ runId: "run_1" });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("omega dev's cron routes", () => {
  async function dev() {
    const store = await StudioDevStore.open({ location: ":memory:" });
    const routes: ServeDevRoutes = serveDevRoutes({ devStore: store, project: () => ({ entries: [{ id: "greet" }] }) as unknown as StudioProject,
      studio: { host: "127.0.0.1", port: 9, token: "dev-fixture-token" }, crons: { tickMs: 1_000 } });
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      void routes.handle(req, res, pathname).then(answered => { if (!answered) { res.writeHead(404); res.end(); } });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await routes.stop(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return async (method: string, route: string, body?: unknown) => {
      const response = await fetch(url + route, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      let json: any;
      try { json = JSON.parse(text); } catch { json = undefined; }
      return { status: response.status, json, text };
    };
  }

  it.each(PLACEMENTS)("refuses %s on create and update and stores nothing", async (label, input) => {
    const call = await dev();
    expectRefused(await call("POST", "/studio/v1/crons", { schedule: "* * * * *", entry: "greet", input }), `${label} create`);
    expect((await call("GET", "/studio/v1/crons")).json.crons).toEqual([]);
    const created = await call("POST", "/studio/v1/crons", { schedule: "* * * * *", entry: "greet", input: CLEAN });
    expect(created.status, created.text).toBe(201);
    expectRefused(await call("PATCH", `/studio/v1/crons/${created.json.id}`, { input }), `${label} update`);
    expect((await call("GET", "/studio/v1/crons")).json.crons).toEqual([created.json]);
  });
});
