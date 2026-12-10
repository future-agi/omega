// Real front server, Studio and worker: receipt identity comes from authentication, never a client actor header.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import type { StudioReceiptList } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";
import * as studioMount from "./mounts/studio.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-receipt-deployment-token-0000000000";
const CUSTOM_AUTH = "Bearer synthetic-receipt-custom-credential-000000";
const PRIVATE_ATTRIBUTE = "synthetic-receipt-private-attribute";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(customAuth: boolean, middleware = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "receipt-actor-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }],
    ...(customAuth ? { auth: { path: "./auth.mjs:auth" } } : {}),
    ...(middleware ? { http: { middleware: [{ module: "./middleware.mjs", export: "middleware" }] } } : {})
  }));
  if (middleware) await writeFile(path.join(dir, "middleware.mjs"), `
    export async function middleware(request, next) {
      request.headers.set("x-omega-actor", "user:mallory-middleware");
      return next();
    }
  `);
  if (customAuth) await writeFile(path.join(dir, "auth.mjs"), `
    let userId = "alice";
    export function setUserId(id) { userId = id; }
    export const auth = {
      authenticate: () => ({ kind: "user", id: userId, attributes: { private: ${JSON.stringify(PRIVATE_ATTRIBUTE)} } }),
      auth: { "*": () => ({ allow: true }) }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  try {
    const at = "2026-01-01T00:00:00.000Z";
    seed.threads.create({ id: "thread", entryId: "greet", name: "Before", metadata: {}, createdAt: at, updatedAt: at });
  } finally { seed.close(); }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const auth = customAuth ? await importUserModule("./auth.mjs", dir) as { setUserId(id: string): void } : undefined;
  const authorization = customAuth ? CUSTOM_AUTH : `Bearer ${TOKEN}`;
  const forward = vi.spyOn(proxy, "forwardRequest");
  async function write(extra: Record<string, string> = {}) {
    const response = await fetch(server.url + "/studio/v1/threads/thread", {
      method: "PATCH", headers: { authorization, "content-type": "application/json", ...extra }, body: JSON.stringify({ name: "After" })
    });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    const receiptId = response.headers.get("studio-receipt-id");
    expect(receiptId).toBeTruthy();
    const receipt = (await receipts()).find(item => item.id === receiptId);
    expect(receipt).toBeDefined();
    return receipt!;
  }
  async function receipts() {
    const listed = await fetch(server.url + "/studio/v1/receipts", { headers: { authorization } });
    expect(listed.status).toBe(200);
    const upstreamAuthorization = forward.mock.calls.at(-1)?.[2].authorization;
    expect(upstreamAuthorization).toMatch(/^Bearer /);
    const text = await listed.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(authorization);
    expect(text).not.toContain(CUSTOM_AUTH.slice("Bearer ".length));
    expect(text).not.toContain(upstreamAuthorization!);
    expect(text).not.toContain(upstreamAuthorization!.slice("Bearer ".length));
    expect(text).not.toContain(PRIVATE_ATTRIBUTE);
    expect(text).not.toContain("mallory");
    return (JSON.parse(text) as StudioReceiptList).receipts;
  }
  const post = (pathname: string, body: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method: "POST", headers: { authorization, "content-type": "application/json", ...extra }, body: JSON.stringify(body)
  });
  return { write, auth, post, receipts, server };
}

describe("served receipt actors", () => {
  it("custom-auth write records user:alice without either credential or private attributes", async () => {
    const f = await fixture(true);
    expect(await f.write()).toMatchObject({ actor: "user:alice", action: "thread.update" });
  }, 60_000);

  it("deployment bearer write records token rather than the bearer value", async () => {
    const f = await fixture(false);
    expect(await f.write()).toMatchObject({ actor: "token", action: "thread.update" });
  }, 60_000);

  it.each([
    { name: "custom auth", custom: true, actor: "user:alice" },
    { name: "bearer auth", custom: false, actor: "token" }
  ])("$name cannot be overridden by a client actor header", async ({ custom, actor }) => {
    const f = await fixture(custom);
    expect((await f.write({ "X-Omega-Actor": "user:mallory" })).actor).toBe(actor);
  }, 60_000);

  it("bounds authenticated user ids before transporting them as headers", async () => {
    const f = await fixture(true);
    const cases = [
      { id: "a".repeat(200), actor: `user:${"a".repeat(200)}` },
      { id: "a".repeat(201), actor: "user" },
      { id: "al\u0000ice", actor: "user" },
      { id: "al\tice", actor: "user" },
      { id: "al\u007fice", actor: "user" },
      { id: "al\u0085ice", actor: "user" },
      // HTTP header values cannot carry arbitrary Unicode, and trailing whitespace is trimmed in transit.
      { id: "alice☃", actor: "user" },
      { id: "alice ", actor: "user" }
    ];
    for (const { id, actor } of cases) {
      f.auth!.setUserId(id);
      expect((await f.write()).actor).toBe(actor);
    }
  }, 60_000);

  it("successive authenticated users keep distinct actors on the same server", async () => {
    const f = await fixture(true);
    expect((await f.write()).actor).toBe("user:alice");
    f.auth!.setUserId("bob");
    expect((await f.write()).actor).toBe("user:bob");
  }, 60_000);
});

describe.each([
  { name: "custom auth", custom: true, actor: "user:alice" },
  { name: "bearer auth", custom: false, actor: "token" }
])("delegated receipt actors with $name", ({ custom, actor }) => {
  it.each([false, true])("MCP tools/call stamps run receipts (forged header: %s)", async forged => {
    const f = await fixture(custom);
    const transport = vi.spyOn(globalThis, "fetch");
    const response = await f.post("/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "greet", arguments: { input: "Ada" } }
    }, forged ? { "X-Omega-Actor": "user:mallory" } : {});
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(false);
    const upstream = transport.mock.calls.filter(([url]) => new URL(String(url)).port === String(f.server.studioPort));
    expect(upstream.length).toBeGreaterThanOrEqual(3); // entry, run start and join
    for (const [, init] of upstream) expect(new Headers(init?.headers).get("x-omega-actor")).toBe(actor);
    const started = (await f.receipts()).filter(receipt => receipt.action === "run.start");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ actor, operationId: "createRun" });
    expect(started[0]!.runId).toBeTruthy();
  }, 60_000);

  it("A2A message/send stamps the created run despite a forged actor header", async () => {
    const f = await fixture(custom);
    const transport = vi.spyOn(globalThis, "fetch");
    const response = await f.post("/a2a/greet", {
      jsonrpc: "2.0", id: 1, method: "message/send", params: {
        message: { kind: "message", role: "user", messageId: "receipt-message", parts: [{ kind: "text", text: "Ada" }] },
        configuration: { blocking: true }
      }
    }, { "X-Omega-Actor": "user:mallory" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    expect(body.result.status.state).toBe("completed");
    const upstream = transport.mock.calls.filter(([url]) => new URL(String(url)).port === String(f.server.studioPort));
    expect(upstream.length).toBeGreaterThanOrEqual(4); // entry, run start, read and join
    for (const [, init] of upstream) expect(new Headers(init?.headers).get("x-omega-actor")).toBe(actor);
    const started = (await f.receipts()).filter(receipt => receipt.action === "run.start");
    expect(started).toHaveLength(1);
    // Row 28: A2A sends run on an entry-bound thread, so the run is created by createThreadRun.
    expect(started[0]).toMatchObject({ actor, operationId: "createThreadRun", runId: body.result.id });
  }, 60_000);

  it("custom middleware dispatch retains the context principal, not request actor headers", async () => {
    const f = await fixture(custom, true);
    expect(await f.write({ "X-Omega-Actor": "user:mallory" })).toMatchObject({ actor, action: "thread.update" });
  }, 60_000);
});

it("the shared actor mapping preserves bounds and omits unauthenticated actors", () => {
  const { receiptActor } = studioMount;
  expect(receiptActor(undefined)).toBeUndefined();
  expect(receiptActor({ kind: "token" })).toBe("token");
  expect(receiptActor({ kind: "user", id: "alice", attributes: { private: PRIVATE_ATTRIBUTE } })).toBe("user:alice");
  expect(receiptActor({ kind: "user", id: "a".repeat(200) })).toBe(`user:${"a".repeat(200)}`);
  for (const id of ["", "a".repeat(201), "alice ", " alice", "alice\u0000", "alice\t", "alice☃"]) {
    expect(receiptActor({ kind: "user", id })).toBe("user");
  }
});

async function listen(server: Server) {
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeIdleConnections();
  }));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return (server.address() as AddressInfo).port;
}

it.each([
  { name: "no principal", actor: undefined, expected: null },
  { name: "authenticated principal", actor: "user:alice", expected: "user:alice" }
])("proxy removes all client actor header casing with $name", async ({ actor, expected }) => {
  const upstreamPort = await listen(createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ actor: req.headers["x-omega-actor"] ?? null, ordinary: req.headers["x-fixture"] }));
  }));
  const frontPort = await listen(createServer((req, res) => {
    // IncomingMessage normally lowercases names; also cover a middleware-provided differently-cased entry.
    req.headers["X-OMEGA-ACTOR"] = "user:mallory-uppercase";
    void proxy.forwardRequest(req, res, {
      upstream: { host: "127.0.0.1", port: upstreamPort }, authorization: null,
      ...(actor === undefined ? {} : { actor }),
      onUnavailable: response => { response.writeHead(502); response.end(); }
    });
  }));
  const response = await fetch(`http://127.0.0.1:${frontPort}/`, {
    headers: { "X-Omega-Actor": "user:mallory", "x-fixture": "preserved" }
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor: expected, ordinary: "preserved" });
});
