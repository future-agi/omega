// Managed revision cutover: a call paused on the previous revision is answered "expired by redeploy" by the next one.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";
import type { ServeMountContext } from "./types.js";

const TOKEN = Buffer.alloc(32, 11).toString("base64url");
const PRIVATE = Buffer.alloc(32, 12).toString("base64url");
const REVISION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
const CALL = { name: "greet", arguments: { input: { name: "Ada" } }, _meta: META };
const HEADERS = { "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
function waiting(checkpointId = "checkpoint-1", nodeId = "approve") {
  return {
    id: "run-1", status: "waiting", lastCheckpointId: checkpointId, output: null,
    checkpoints: [{ id: checkpointId, phase: "waiting", nextNodeIds: [nodeId] }],
    approvals: [{ runId: "run-1", checkpointId, nodeId, approvalId: nodeId, reason: PRIVATE, input: PRIVATE }],
  };
}
async function fixture(options: Partial<Pick<FrontServerOptions, "auth" | "authenticate" | "upstream" | "mcpContinuationPath" | "mcpContinuationPredecessors">> = {}) {
  const seen: Array<{ method: string; path: string; body: unknown; prefer: string | undefined }> = [];
  const state = {
    run: waiting() as Record<string, unknown>,
    next: { id: "run-1", status: "succeeded", output: { approved: true } } as Record<string, unknown>,
    draining: false, failResume: false, beforeResume: async () => {},
  };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null, prefer: req.headers.prefer });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (path === "/studio/v1/entries/greet" || path === "/studio/v1/entries/other") {
        return reply(200, { id: path.endsWith("greet") ? "greet" : "other", status: "ready", runnable: true });
      }
      if (path === "/studio/v1/runs" && method === "POST") return reply(202, { id: "run-1", status: "running" });
      if (["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/join"].includes(path)) return reply(200, state.run);
      if (path === "/studio/v1/runs/run-1/resume" && method === "POST") {
        await state.beforeResume();
        if (state.failResume) return reply(500, { error: { code: "unknown", message: PRIVATE } });
        state.run = state.next;
        return reply(202, { id: "run-1", status: "running" });
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  let context: ServeMountContext | undefined;
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
    mounts: [{ ...mcpMount, handle: (c) => { context = c; return mcpMount.handle(c); } }],
    ...options,
  });
  cleanups.push(() => front.close(100));
  const post = (params: Record<string, unknown> = CALL, headers: Record<string, string> = HEADERS, method = "tools/call") =>
    fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const resumes = () => seen.filter((request) => request.path.endsWith("/resume"));
  return { state, seen, front, post, resumes, context: () => context! };
}
async function issued(f: Awaited<ReturnType<typeof fixture>>, params: Record<string, unknown> = CALL) {
  const response = await f.post(params);
  expect(response.status).toBe(200);
  const result = (await response.json()).result;
  expect(result.resultType).toBe("input_required");
  expect(result.requestState).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const keys = Object.keys(result.inputRequests);
  expect(keys).toHaveLength(1);
  return { result, key: keys[0] as string, token: result.requestState as string };
}
function continuation(token: string, key: string, approved = true) {
  return { ...CALL, requestState: token, inputResponses: { [key]: { action: "accept", content: { approved } } } };
}
async function invalidState(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
}

const redeployed = { error: { code: -32602, message: "requestState expired by redeploy: this call paused on an earlier revision; call the tool again" } };

describe("managed revision cutover and paused MCP calls", () => {
  it("answers a call paused on the previous revision with expired by redeploy, never resuming or losing it silently", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-redeploy-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = path.join(dir, "runs.sqlite"), r1 = `${store}.mcp-continuations.r1.sqlite`, r2 = `${store}.mcp-continuations.r2.sqlite`;
    // Revision 1 keeps serving (and owning its store) while revision 2 is activated beside it, as during a cutover.
    const previous = await fixture({ mcpContinuationPath: r1 });
    const { token, key } = await issued(previous);
    const current = await fixture({ mcpContinuationPath: r2, mcpContinuationPredecessors: [r1, `${store}.mcp-continuations.sqlite`] });
    const refused = await current.post(continuation(token, key));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject(redeployed);
    expect(current.resumes()).toEqual([]);
    // A token no revision issued still reads as an ordinary invalid state.
    await invalidState(await current.post(continuation("A".repeat(43), key)));
    // The new revision's own pauses work, and the old revision still resumes its own call.
    const fresh = await issued(current);
    expect((await current.post(continuation(fresh.token, fresh.key))).status).toBe(200);
    expect((await previous.post(continuation(token, key))).status).toBe(200);
  });

  it("does not claim a redeploy for an expired or absent predecessor store", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-redeploy-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = path.join(dir, "runs.sqlite");
    const current = await fixture({ mcpContinuationPath: `${store}.mcp-continuations.r2.sqlite`,
      mcpContinuationPredecessors: [`${store}.mcp-continuations.r1.sqlite`] });
    await invalidState(await current.post(continuation("B".repeat(43), "checkpoint-1")));
  });
});
