import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";

// A2A 1.0 §3.2.6/§3.3.4 (extension negotiation), §4.4.3/§4.4.4 (capabilities.extensions, AgentExtension) and §3.3.2/§4.6.3/§5.4 (ExtensionSupportRequiredError).
const TOKEN = Buffer.alloc(32, 3).toString("base64url");
const PRIVATE = Buffer.alloc(32, 4).toString("base64url");
const REQUIRED = "https://ext.example/required/v1";
const OPTIONAL = "https://ext.example/optional/v1";
const UNKNOWN = "https://ext.example/unknown/v1";
const declared = [{ uri: REQUIRED, description: "Needed by this agent", required: true }, { uri: OPTIONAL, description: "Nice to have" }];
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const v1Message = { role: "ROLE_USER", messageId: "ext-1", parts: [{ text: "Ada" }] };
const cleanups: Array<() => Promise<void>> = [];
const FROM_ENV = Symbol("no a2aExtensions option");
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(a2aExtensions: unknown = declared, env?: Record<string, string>) {
  const entry = { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null };
  const run = { id: "r1", entryId: "greet", threadId: "thread-1", status: "succeeded", output: { greeting: "Hello" } };
  const upstream = createServer((req, res) => {
    req.resume();
    const reply = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const path = req.url ?? "/";
    if (path === "/studio/v1/entries/greet") return reply(200, entry);
    if (path === "/studio/v1/threads" && req.method === "POST") return reply(201, { id: "thread-1", entryId: "greet", name: "",
      metadata: {}, status: "idle", runs: [], runCount: 0, lastRunId: null, lastRunStatus: null,
      createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" });
    if (req.method === "POST" && path.endsWith("/runs")) return reply(202, run);
    // A v1 SendMessage blocks by default, so the accepted request joins the run before it answers.
    if (path === "/studio/v1/runs/r1" || path === "/studio/v1/runs/r1/join") return reply(200, run);
    reply(404, { error: { code: "not_found", message: PRIVATE } });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = { decide: () => ({ kind: "same" }), corsHeaders: () => ({}), preflight: () => undefined } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, origins, draining: () => false, ...(a2aExtensions === FROM_ENV ? {} : { a2aExtensions: a2aExtensions as never }), ...(env ? { env } : {}),
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  } as FrontServerOptions);
  cleanups.push(() => front.close(100));
  const base = `http://127.0.0.1:${front.port}/a2a/greet`;
  const rpc = (extra: Record<string, string>, message: unknown = v1Message, method = "SendMessage") => fetch(base, {
    method: "POST", headers: { ...headers, "a2a-version": "1.0", ...extra },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { message } }) });
  const rest = (extra: Record<string, string>, message: unknown = v1Message) => fetch(`${base}/v1/message:send`, {
    method: "POST", headers: { ...headers, "content-type": "application/a2a+json", "a2a-version": "1.0", ...extra },
    body: JSON.stringify({ message }) });
  const card = (extra: Record<string, string> = {}) => fetch(`${base}/.well-known/agent-card.json`, { headers: { ...headers, "a2a-version": "1.0", ...extra } });
  return { rpc, rest, card };
}

describe("A2A extension negotiation", () => {
  it("answers -32008 when a required extension is not declared by the request", async () => {
    const f = await serve();
    const response = await f.rpc({});
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error.code).toBe(-32008);
    expect(body).not.toHaveProperty("result");
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
    expect(response.headers.get("a2a-extensions")).toBeNull();
  });

  it("answers -32008 when the request only declares an optional extension", async () => {
    const f = await serve();
    const body = await (await f.rpc({ "a2a-extensions": OPTIONAL })).json();
    expect(body.error.code).toBe(-32008);
  });

  it("proceeds and echoes the activated header when the required extension is declared in A2A-Extensions", async () => {
    const f = await serve();
    const response = await f.rpc({ "a2a-extensions": `${REQUIRED}, ${OPTIONAL}` });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toHaveProperty("result");
    expect(body).not.toHaveProperty("error");
    expect(response.headers.get("a2a-extensions")!.split(",").map((value) => value.trim()).sort()).toEqual([OPTIONAL, REQUIRED].sort());
  });

  it("honours message.extensions as a declaration", async () => {
    const f = await serve();
    const response = await f.rpc({}, { ...v1Message, extensions: [REQUIRED] });
    const body = await response.json();
    expect(body).toHaveProperty("result");
    expect(response.headers.get("a2a-extensions")).toBe(REQUIRED);
  });

  it("ignores an unsupported optional extension without activating it", async () => {
    const f = await serve();
    const response = await f.rpc({ "a2a-extensions": `${REQUIRED}, ${UNKNOWN}` });
    expect(await response.json()).toHaveProperty("result");
    expect(response.headers.get("a2a-extensions")).toBe(REQUIRED);
  });

  it("with no extensions configured ignores every requested extension and echoes none", async () => {
    const f = await serve([]);
    const response = await f.rpc({ "a2a-extensions": UNKNOWN });
    expect(await response.json()).toHaveProperty("result");
    expect(response.headers.get("a2a-extensions")).toBeNull();
  });

  it("lists the configured extensions in capabilities.extensions of the card", async () => {
    const f = await serve();
    const card = await (await f.card()).json();
    expect(card.capabilities.extensions).toEqual([
      { uri: REQUIRED, description: "Needed by this agent", required: true }, { uri: OPTIONAL, description: "Nice to have" }]);
    const bare = await (await (await serve([])).card()).json();
    expect(bare.capabilities).not.toHaveProperty("extensions");
  });

  it("maps -32008 over HTTP+JSON to 400 FAILED_PRECONDITION with reason EXTENSION_SUPPORT_REQUIRED", async () => {
    const f = await serve();
    const response = await f.rest({});
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.status).toBe("FAILED_PRECONDITION");
    expect(body.error.details[0].reason).toBe("EXTENSION_SUPPORT_REQUIRED");
    const accepted = await f.rest({ "a2a-extensions": REQUIRED });
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("a2a-extensions")).toBe(REQUIRED);
  });

  it("reads OMEGA_A2A_EXTENSIONS from the serve environment when the option is absent", async () => {
    const f = await serve(FROM_ENV, { OMEGA_A2A_EXTENSIONS: JSON.stringify([{ uri: REQUIRED, required: true }]) });
    expect((await (await f.rpc({})).json()).error.code).toBe(-32008);
    const accepted = await f.rpc({ "a2a-extensions": REQUIRED });
    expect(await accepted.json()).toHaveProperty("result");
    expect(accepted.headers.get("a2a-extensions")).toBe(REQUIRED);
  });

  it("refuses to start on malformed extension configuration instead of serving without the required ones", async () => {
    await expect(serve("[{\"uri\": ")).rejects.toThrow(/A2A extensions/);
    await expect(serve(FROM_ENV, { OMEGA_A2A_EXTENSIONS: "{\"uri\": \"urn:x\"}" })).rejects.toThrow(/A2A extensions/);
    await expect(serve([{ uri: "not a uri", required: true }])).rejects.toThrow(/A2A extensions/);
    await expect(serve([{ uri: REQUIRED }, { uri: REQUIRED }])).rejects.toThrow(/A2A extensions/);
  });
});
