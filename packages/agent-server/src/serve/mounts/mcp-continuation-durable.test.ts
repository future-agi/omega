import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { createMcpContinuationStore, mcpContinuationTtls, type McpContinuationBinding } from "./mcp-continuation.js";
import { mcpMount } from "./mcp.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    prepare(sql: string): { run(...args: (string | number | null)[]): unknown; all(): Record<string, unknown>[] };
    close(): void;
  };
};
const DAY = 86_400_000, REPLAY = 600_000, ERROR = "Invalid MCP continuation";
const KEY = Buffer.alloc(32, 7);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key)
  ? (value as Record<string, unknown>)[key] : undefined;
const scope = () => ({ caller: "principal-A", tool: "greet", arguments: { input: { name: "Ada" } }, context: null });
const binding = (checkpointId = "checkpoint-1"): McpContinuationBinding => ({ ...scope(), runId: "run-1", checkpointId });
const answers = { approval: true };
const complete = { content: [{ type: "text", text: '{"approved":true}' }], isError: false };
function disk() {
  const directory = mkdtempSync(join(tmpdir(), "mcp-continuation-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "continuations.sqlite");
}
function fixture(options: Partial<Parameters<typeof createMcpContinuationStore>[0]> = {}) {
  let time = 1_000;
  const open = (key = KEY) => {
    const store = createMcpContinuationStore({ capacity: 4, key, now: () => time, ...options });
    cleanups.push(() => store.close());
    return store;
  };
  return { open, setTime: (next: number) => { time = next; } };
}
function inspect(path: string, body: (db: InstanceType<typeof DatabaseSync>) => void) {
  const db = new DatabaseSync(path);
  try { body(db); } finally { db.close(); }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
function noTokenBytes(path: string, tokens: string[]) {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    for (const token of tokens) {
      expect(bytes.includes(Buffer.from(token))).toBe(false);
      expect(bytes.includes(Buffer.from(token, "base64url"))).toBe(false);
    }
  }
}

describe("durable MCP continuation lifetimes and replay", () => {
  it("keeps a paused round for 24 hours, without refresh on repeated mint", () => {
    const f = fixture(), store = f.open(), token = store.mint(binding());
    f.setTime(1_000 + DAY - 1);
    expect(store.resolve(token, scope())).toEqual(binding());
    expect(store.mint(binding())).toBe(token);
    f.setTime(1_000 + DAY);
    expect(() => store.resolve(token, scope())).toThrow(ERROR);
  });

  it("starts each new round's clock at mint, retaining the old round's original deadline", async () => {
    const f = fixture(), store = f.open(), first = store.mint(binding());
    f.setTime(1_000 + DAY - 10);
    const second = store.mint(binding("checkpoint-2"));
    const round = { resultType: "input_required", requestState: second, inputRequests: {} };
    await expect(store.attempt(first, binding(), answers, () => true, () => round)).resolves.toEqual(round);
    f.setTime(1_000 + DAY);
    expect(() => store.resolve(first, scope())).toThrow(ERROR);
    expect(store.resolve(second, scope()).checkpointId).toBe("checkpoint-2");
    f.setTime(1_000 + 2 * DAY - 10);
    expect(() => store.resolve(second, scope())).toThrow(ERROR);
  });

  it.each([complete, { resultType: "complete", ...complete }])("retains a completed result for ten minutes from completion: %j", async (result) => {
    const f = fixture(), store = f.open(), token = store.mint(binding()), resume = vi.fn(() => result);
    f.setTime(1_000 + DAY - 1);
    await expect(store.attempt(token, binding(), answers, () => true, resume)).resolves.toEqual(result);
    f.setTime(1_000 + DAY - 1 + REPLAY - 1);
    await expect(store.attempt(token, binding(), answers, () => true, resume)).resolves.toEqual(result);
    f.setTime(1_000 + DAY - 1 + REPLAY);
    await expect(store.attempt(token, binding(), answers, () => true, resume)).rejects.toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("does not revive an expired in-flight claim when its result finally arrives", async () => {
    const f = fixture(), store = f.open(), token = store.mint(binding()), gate = deferred<unknown>(), started = deferred<void>();
    const pending = store.attempt(token, binding(), answers, () => true, () => { started.resolve(); return gate.promise; });
    const rejected = expect(pending).rejects.toThrow(ERROR);
    await started.promise;
    f.setTime(1_000 + DAY);
    gate.resolve(complete);
    await rejected;
    expect(() => store.resolve(token, scope())).toThrow(ERROR);
  });

  it("caps both clocks with the single TTL setting, without extending the completed default", async () => {
    expect(mcpContinuationTtls(undefined)).toEqual({ pausedTtlMs: DAY, completedTtlMs: REPLAY });
    expect(mcpContinuationTtls("86400")).toEqual({ pausedTtlMs: DAY, completedTtlMs: REPLAY });
    expect(mcpContinuationTtls("3600")).toEqual({ pausedTtlMs: 3_600_000, completedTtlMs: REPLAY });
    const f = fixture(mcpContinuationTtls("60")), store = f.open(), paused = store.mint(binding());
    const completedBinding = { ...binding(), runId: "completed" }, completed = store.mint(completedBinding);
    f.setTime(31_000);
    await store.attempt(completed, completedBinding, answers, () => true, () => complete);
    f.setTime(61_000);
    expect(() => store.resolve(paused, scope())).toThrow(ERROR);
    await expect(store.attempt(completed, completedBinding, answers, () => true, () => { throw new Error("must replay"); })).resolves.toEqual(complete);
    f.setTime(91_000);
    expect(() => store.resolve(completed, scope())).toThrow(ERROR);
  });

  it.each(["", "59", "86401", "1.5", "1e3", " 60", "60 ", "-60", "NaN", "Infinity"]) ("rejects invalid TTL setting %j", (value) => {
    expect(() => mcpContinuationTtls(value)).toThrow(ERROR);
  });

  it("reopens paused state and canonical reissuance with the same key", () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    first.close();
    const second = f.open();
    expect(second.resolve(token, scope())).toEqual(binding());
    expect(Object.isFrozen(second.resolve(token, scope()))).toBe(true);
    expect(second.mint(binding())).toBe(token);
    expect(() => second.resolve(token, { ...scope(), caller: "other" })).toThrow(ERROR);
  });

  it("persists both successful and failed replay latches across reopen", async () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    const failedBinding = { ...binding(), runId: "failed" }, failed = first.mint(failedBinding);
    const resume = vi.fn(() => complete);
    await first.attempt(token, binding(), answers, () => true, resume);
    await expect(first.attempt(failed, failedBinding, answers, () => false, resume)).rejects.toThrow(ERROR);
    first.close();
    const second = f.open(), authorize = vi.fn(() => true);
    await expect(second.attempt(token, binding(), answers, authorize, resume)).resolves.toEqual(complete);
    expect(authorize).toHaveBeenCalledWith(expect.anything(), "replay");
    await expect(second.attempt(token, binding(), { approval: false }, authorize, resume)).rejects.toThrow(ERROR);
    await expect(second.attempt(token, binding(), answers, () => false, resume)).rejects.toThrow(ERROR);
    await expect(second.attempt(failed, failedBinding, answers, authorize, resume)).rejects.toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
    f.setTime(1_000 + REPLAY);
    expect(() => second.resolve(token, scope())).toThrow(ERROR);
  });

  it("never stores token bytes, including a later round in a retained result", async () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    const next = first.mint(binding("checkpoint-2"));
    const round = { resultType: "input_required", requestState: next, inputRequests: {} };
    await first.attempt(token, binding(), answers, () => true, () => round);
    noTokenBytes(path, [token, next]);
    inspect(path, (db) => {
      const hashes = db.prepare("SELECT hash FROM mcp_continuations").all().map((row) => own(row, "hash"));
      expect(hashes).toContain(createHmac("sha256", KEY).update(token).digest("hex"));
      expect(hashes).toContain(createHmac("sha256", KEY).update(next).digest("hex"));
    });
    first.close();
    noTokenBytes(path, [token, next]);
    const second = f.open(), resume = vi.fn();
    await expect(second.attempt(token, binding(), answers, () => true, resume)).resolves.toEqual(round);
    expect(resume).not.toHaveBeenCalled();
    expect(second.resolve(next, scope())).toEqual(binding("checkpoint-2"));
  });

  it("a different deployment key resolves nothing", () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    first.close();
    const changed = f.open(Buffer.alloc(32, 8));
    expect(() => changed.resolve(token, scope())).toThrow(ERROR);
  });

  it("writes an uncertain claim before callbacks and refuses it after interrupted restart", async () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    const gate = deferred<boolean>(), entered = deferred<void>(), resume = vi.fn(() => complete);
    const pending = first.attempt(token, binding(), answers, () => { entered.resolve(); return gate.promise; }, resume);
    const rejected = expect(pending).rejects.toThrow(ERROR);
    inspect(path, (db) => expect(own(db.prepare("SELECT state FROM mcp_continuations").all()[0], "state")).toBe("uncertain"));
    await entered.promise;
    first.close();
    const second = f.open();
    expect(() => second.resolve(token, scope())).toThrow(ERROR);
    await expect(second.attempt(token, binding(), answers, () => true, resume)).rejects.toThrow(ERROR);
    gate.resolve(true);
    await rejected;
    expect(resume).not.toHaveBeenCalled();
  });

  it("refuses a second live store on the same path and admits one after the first closes", () => {
    const path = disk(), f = fixture({ path }), first = f.open();
    expect(() => f.open()).toThrow(/in use by another live server/);
    first.close();
    const second = f.open();
    second.close();
  });

  it("owns its path through a held sqlite lock: a leftover owner file blocks nothing, a live owner blocks", () => {
    const path = disk(), f = fixture({ path });
    writeFileSync(`${path}.owner`, "");
    const first = f.open();
    // Another connection, as a second server would open it, cannot take the owner lock while the first store lives.
    const other = new DatabaseSync(`${path}.owner`);
    expect(() => other.exec("BEGIN EXCLUSIVE;")).toThrow();
    other.close();
    first.close();
    const second = f.open();
    second.close();
  });

  it("claims atomically in the database: a row another owner already claimed is never resumed here", async () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    inspect(path, (db) => { db.prepare("UPDATE mcp_continuations SET state = 'uncertain', answers = ?").run("[]"); });
    const resume = vi.fn(() => complete);
    await expect(first.attempt(token, binding(), answers, () => true, resume)).rejects.toThrow(ERROR);
    expect(resume).not.toHaveBeenCalled();
    first.close();
  });

  it("does not publish a late successful write over a restarted uncertain claim", async () => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    const gate = deferred<unknown>(), entered = deferred<void>();
    const resume = vi.fn(() => { entered.resolve(); return gate.promise; });
    const pending = first.attempt(token, binding(), answers, () => true, resume);
    const rejected = expect(pending).rejects.toThrow(ERROR);
    await entered.promise;
    first.close();
    const second = f.open();
    gate.resolve(complete);
    await rejected;
    await expect(second.attempt(token, binding(), answers, () => true, resume)).rejects.toThrow(ERROR);
    second.close();
    expect(() => f.open().resolve(token, scope())).toThrow(ERROR);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["binding", "{}"], ["binding", '{"__proto__":{"caller":"inherited"}}'],
    ["binding", JSON.stringify({ ...binding(), form: { requestedSchema: {} } })],
    ["binding", JSON.stringify({ ...binding(), context: "x".repeat(65_537) })],
    ["answers", "{"], ["outcome", '{"ok":true}'], ["nonce", "bad"], ["state", "unexpected"],
  ])("drops corrupt %s rows on open", async (column, value) => {
    const path = disk(), f = fixture({ path }), first = f.open(), token = first.mint(binding());
    await first.attempt(token, binding(), answers, () => true, () => complete);
    first.close();
    inspect(path, (db) => { db.prepare(`UPDATE mcp_continuations SET ${column} = ?`).run(value); });
    const second = f.open();
    expect(() => second.resolve(token, scope())).toThrow(ERROR);
    inspect(path, (db) => expect(db.prepare("SELECT hash FROM mcp_continuations").all()).toEqual([]));
  });

  it("deletes expired rows on open and never evicts an unexpired paused entry at capacity", () => {
    const path = disk(), f = fixture({ path, capacity: 1 }), first = f.open(), token = first.mint(binding());
    first.close();
    const second = f.open();
    expect(() => second.mint({ ...binding(), runId: "another" })).toThrow(ERROR);
    expect(second.resolve(token, scope())).toEqual(binding());
    second.close();
    f.setTime(1_000 + DAY);
    const third = f.open();
    inspect(path, (db) => expect(db.prepare("SELECT hash FROM mcp_continuations").all()).toEqual([]));
    expect(third.mint(binding())).not.toBe(token);
  });

  it("retains the legacy in-memory API, failure latch, explicit TTL, and idempotent close", async () => {
    const f = fixture({ ttlMs: 100 }), first = f.open(), token = first.mint(binding());
    expect(() => f.open().resolve(token, scope())).toThrow(ERROR);
    const resume = vi.fn(() => ({ status: "waiting" }));
    await first.attempt(token, binding(), answers, () => true, resume);
    f.setTime(1_099);
    await first.attempt(token, binding(), answers, () => true, resume);
    expect(resume).toHaveBeenCalledTimes(1);
    f.setTime(1_100);
    expect(() => first.resolve(token, scope())).toThrow(ERROR);
    first.close(); first.close();
    expect(() => first.mint(binding())).toThrow(ERROR);
  });
});

const FRONT_TOKEN = Buffer.alloc(32, 11).toString("base64url");
const REVISION = "2026-07-28";
const CALL = { name: "greet", arguments: { input: { name: "Ada" } }, _meta: {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
} };
async function endpoint(path?: string, env: NodeJS.ProcessEnv = {}) {
  let run: unknown = {
    id: "run-1", status: "waiting", lastCheckpointId: "checkpoint-1", output: null,
    checkpoints: [{ id: "checkpoint-1", phase: "waiting", nextNodeIds: ["approve"] }],
    approvals: [{ runId: "run-1", checkpointId: "checkpoint-1", nodeId: "approve", approvalId: "approve", reason: "approval", input: null }],
  };
  let resumes = 0, starts = 0;
  const upstream = createServer((req, res) => {
    req.resume();
    let value: unknown;
    if (req.url === "/studio/v1/entries/greet") value = { id: "greet", status: "ready", runnable: true };
    else if (req.url === "/studio/v1/runs" && req.method === "POST") { starts++; value = { id: "run-1", status: "running" }; }
    else if (req.url === "/studio/v1/runs/run-1/resume" && req.method === "POST") {
      resumes++; run = { id: "run-1", status: "succeeded", output: { approved: true } };
      value = { id: "run-1", status: "running" };
    } else if (["/studio/v1/runs/run-1", "/studio/v1/runs/run-1/join"].includes(req.url ?? "")) value = run;
    else { res.writeHead(404); res.end(); return; }
    res.writeHead(req.method === "POST" ? 202 : 200, { "content-type": "application/json" }); res.end(JSON.stringify(value));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const open = async () => {
    const front = await startFrontServer({
      host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(FRONT_TOKEN).digest("hex")}`,
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "fixture-upstream" },
      studioPage: false, draining: () => false, env,
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"],
      mounts: [mcpMount], ...(path === undefined ? {} : { mcpContinuationPath: path }),
    });
    cleanups.push(() => front.close(100));
    const post = (params: object = CALL) => fetch(`http://127.0.0.1:${front.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${FRONT_TOKEN}`, "content-type": "application/json",
        "MCP-Protocol-Version": REVISION, "Mcp-Method": "tools/call", "Mcp-Name": "greet" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    });
    return { front, post };
  };
  return { open, counts: () => ({ resumes, starts }) };
}

describe("front-server continuation persistence", () => {
  it("resumes a paused MCP round after restart and replays completion after another restart", async () => {
    const f = await endpoint(disk()), first = await f.open();
    const issued = own(await (await first.post()).json(), "result");
    expect(own(issued, "resultType")).toBe("input_required");
    const token = own(issued, "requestState"), requests = own(issued, "inputRequests");
    expect(typeof token).toBe("string");
    const key = Object.keys(requests as object)[0]!;
    const params = { ...CALL, requestState: token, inputResponses: { [key]: { action: "accept", content: { approved: true } } } };
    await first.front.close(100);
    const second = await f.open();
    expect(own(await (await second.post({ ...CALL, requestState: token })).json(), "result")).toEqual(issued);
    const response = await second.post(params);
    expect(response.status).toBe(200);
    const completed = await response.json();
    expect(own(completed, "result")).toEqual(complete);
    await second.front.close(100);
    const third = await f.open(), replay = await third.post(params);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(completed);
    expect(f.counts()).toEqual({ starts: 1, resumes: 1 });
  });

  it("wires the TTL environment setting without needing a SQLite path", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const f = await endpoint(undefined, { OMEGA_MCP_CONTINUATION_TTL_SECONDS: "60" }), server = await f.open();
    const issued = own(await (await server.post()).json(), "result"), token = own(issued, "requestState");
    expect(typeof token).toBe("string");
    clock.mockReturnValue(61_000);
    const expired = await server.post({ ...CALL, requestState: token });
    expect(expired.status).toBe(400);
    expect(await expired.json()).toMatchObject({ error: { code: -32602, message: "Invalid or expired requestState" } });
    expect(f.counts()).toEqual({ starts: 1, resumes: 0 });
  });
});
