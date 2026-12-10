// omega threads state|history|create|update|delete|prune|copy against a fake Studio server that records every request.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { captureProfileRequester, createProfile, profileHome, setActiveProfile, setProfileConnection } from "./chat/profiles.js";
import { regExpReplace, regExpTest } from "./own-fields.js";

/** A value as one shell word: bare when it holds only plain characters, else single-quoted. */
const shellWord = (value: string) => regExpTest(/^[A-Za-z0-9_\/.:@%+=,~-]+(?![\s\S])/, value) ? value : `'${regExpReplace(value, /'/g, "'\\''")}'`;

const TOKEN = "SYNTHETICthreadsToken0000TEST";
const directories: string[] = [], servers: Server[] = [];
let suiteRoot: string;
beforeAll(async () => {
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  suiteRoot = await mkdtemp(join(root, "threads-admin-suite-"));
});
afterAll(async () => { await rm(suiteRoot, { recursive: true, force: true }); });
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

const view = (id: string, extra: Record<string, unknown> = {}) => ({ id, entryId: null, name: id, metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", ...extra });
interface Seen { method: string; path: string; search: URLSearchParams; headers: IncomingMessage["headers"]; body: unknown }
interface Answer { status?: number; body?: unknown }
type Handler = (seen: Seen) => Answer | undefined;

async function fixture(handler: Handler = () => undefined) {
  const dir = await mkdtemp(join(suiteRoot, "case-")); directories.push(dir);
  vi.stubEnv("HOME", dir); vi.stubEnv("USERPROFILE", dir); vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_THREADS_SERVER", undefined); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", undefined);
  createProfile({ name: "active" }); setActiveProfile(process.env, "active");
  const tokenFile = join(dir, "token"), profileFile = join(profileHome(), "token");
  await writeFile(tokenFile, TOKEN, { mode: 0o600 }); await writeFile(profileFile, TOKEN, { mode: 0o600 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8"), parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      const entry: Seen = { method: req.method ?? "", path: parsed.pathname, search: parsed.searchParams, headers: req.headers, body: raw === "" ? undefined : JSON.parse(raw) };
      seen.push(entry);
      const answer = handler(entry) ?? { status: 404, body: { error: { code: "not_found", message: "route not found" } } };
      res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body ?? {}));
    });
  });
  servers.push(server); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setProfileConnection(process.env, "active", { studioServer: url, tokenFile: profileFile }, captureProfileRequester());
  const run = async (args: string[], io: { interactive?: boolean; stderrTerminal?: boolean; confirm?: (q: string) => Promise<boolean>; now?: () => number } = {}) => {
    const { threadsAdminCommand } = await import("./threads-admin.js");
    let stdout = "", stderr = "";
    const code = await threadsAdminCommand(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; }, interactive: false, stderrTerminal: false, ...io });
    return { code, stdout, stderr };
  };
  const connect = ["--server", url, "--token-file", tokenFile];
  /** The 2.8 next step: the threads list command over the pair this run used. */
  const listHint = (server = url, file = tokenFile) => `List threads with: omega threads list --server ${shellWord(server)} --token-file ${shellWord(file)}`;
  /** What a next-step command carries after a flags-pair run: the same pair. */
  const pair = ` --server ${shellWord(url)} --token-file ${shellWord(tokenFile)}`;
  return { run, seen, url, dir, tokenFile, connect, profileFile, listHint, pair };
}

const writes = (seen: Seen[]) => seen.filter((entry) => entry.method !== "GET");
const history = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ runId: "run-1", threadId: "t1", metadata: { step: from + i },
  checkpoint: { id: `cp-${from + i}`, phase: "after_superstep", superstep: from + i, createdAt: "2026-11-01T00:00:00Z", nextNodeIds: ["a"], completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], state: {} } }));

describe("omega threads state", () => {
  const stateBody = { threadId: "t1", runId: "run-1", state: { runId: "run-1", threadId: "t1", status: "interrupted", checkpointId: "cp-2", phase: "after_superstep", superstep: 2,
    values: { messages: ["hello"] }, next: ["review"], completed: ["draft"], output: null }, native: { created_at: "2026-11-01T01:02:03Z", interrupts: [{ id: "i1", value: "ok?" }] } };

  it("state prints the values, next nodes, checkpoint id, created time and interrupts", async () => {
    const f = await fixture(() => ({ body: stateBody }));
    const result = await f.run(["state", "t1", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen.map((s) => [s.method, s.path])).toEqual([["GET", "/studio/v1/threads/t1/state"]]);
    expect(result.stdout).toContain("checkpoint cp-2");
    expect(result.stdout).toContain("created 2026-11-01T01:02:03Z");
    expect(result.stdout).toContain("next: review");
    expect(result.stdout).toContain("interrupts: 1");
    expect(result.stdout).toContain('values: {"messages":["hello"]}');
    expect(result.stdout).not.toContain(TOKEN);
  });

  it("state --json is complete and sends subgraphs and the checkpoint selector", async () => {
    const f = await fixture(() => ({ body: stateBody }));
    const result = await f.run(["state", "t1", "--subgraphs", "--checkpoint", "cp-1", "--json", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen[0]!.search.get("subgraphs")).toBe("true");
    expect(f.seen[0]!.search.get("checkpointId")).toBe("cp-1");
    expect(JSON.parse(result.stdout)).toMatchObject({ threadId: "t1", runId: "run-1", checkpointId: "cp-2", values: { messages: ["hello"] }, next: ["review"], createdAt: "2026-11-01T01:02:03Z" });
  });

  it("state may read through the active profile", async () => {
    const f = await fixture(() => ({ body: stateBody }));
    const result = await f.run(["state", "t1"]);
    expect(result.code).toBe(0);
    expect(f.seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("a missing thread is named with the threads list command that shows what exists, with exit 1", async () => {
    const f = await fixture(() => ({ status: 404, body: { error: { code: "thread_not_found", message: "Thread not found" } } }));
    const result = await f.run(["state", "nope", ...f.connect]);
    expect([result.code, result.stdout, result.stderr]).toEqual([1, "", `error: no thread nope on this server. ${f.listHint()}\n`]);
  });
});

describe("omega threads history", () => {
  it("history prints one line per checkpoint and follows the server's paging up to --limit", async () => {
    const f = await fixture((s) => s.search.get("before") === null
      ? { body: { order: "newest_first", items: history(3), before: "cp-2" } } : { body: { order: "newest_first", items: history(3, 3), before: null } });
    const result = await f.run(["history", "t1", "--limit", "5", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen.map((s) => [s.path, s.search.get("limit"), s.search.get("before")])).toEqual([
      ["/studio/v1/threads/t1/history", "5", null], ["/studio/v1/threads/t1/history", "2", "cp-2"]]);
    expect(result.stdout.trim().split("\n")).toHaveLength(5 + 1);
    expect(result.stdout).toContain("cp-0  step 0  next a");
    expect(result.stdout).toContain("omega threads history t1 --before cp-4");
  });

  it("history --before starts after that checkpoint and --json reports the cursor", async () => {
    const f = await fixture(() => ({ body: { order: "newest_first", items: history(2, 7), before: "cp-8" } }));
    const result = await f.run(["history", "t1", "--before", "cp-6", "--limit", "2", "--json", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen[0]!.search.get("before")).toBe("cp-6");
    expect(JSON.parse(result.stdout)).toMatchObject({ threadId: "t1", checkpoints: [{ id: "cp-7", step: 7, next: ["a"] }, { id: "cp-8", step: 8 }], before: "cp-8" });
  });

  it.each(["0", "-1", "abc", "10001"])("history refuses --limit %s with exit 2 and no request", async (limit) => {
    const f = await fixture();
    expect((await f.run(["history", "t1", "--limit", limit, ...f.connect])).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
});

describe("omega threads create, update and copy", () => {
  it("create sends the exact body and the Idempotency-Key, and a rerun with the same key sends the same key", async () => {
    const f = await fixture((s) => ({ status: 201, body: view((s.body as { threadId: string }).threadId, { metadata: { team: "a" } }) }));
    const args = ["create", "--thread-id", "t-new", "--metadata", '{"team":"a"}', "--if-exists", "do_nothing", "--idempotency-key", "key-1", ...f.connect];
    const first = await f.run(args), again = await f.run(args);
    expect([first.code, again.code]).toEqual([0, 0]);
    expect(f.seen.map((s) => [s.method, s.path, s.body, s.headers["idempotency-key"]])).toEqual([
      ["POST", "/studio/v1/threads", { threadId: "t-new", metadata: { team: "a" }, ifExists: "do_nothing" }, "key-1"],
      ["POST", "/studio/v1/threads", { threadId: "t-new", metadata: { team: "a" }, ifExists: "do_nothing" }, "key-1"]]);
    expect(first.stdout).toBe(`Created thread t-new (status: idle)\nNext: omega threads state t-new${f.pair}\n`);
  });

  it("create --json prints the thread summary and reads --metadata-file", async () => {
    const f = await fixture(() => ({ status: 201, body: view("t-2", { metadata: { k: 1 } }) }));
    const file = join(suiteRoot, "metadata.json");
    await writeFile(file, '{"k":1}');
    const result = await f.run(["create", "--metadata-file", file, "--json", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen[0]!.body).toEqual({ metadata: { k: 1 } });
    expect(JSON.parse(result.stdout)).toMatchObject({ thread: { id: "t-2", status: "idle", metadataKeys: ["k"] } });
  });

  it("update PATCHes the metadata with the key", async () => {
    const f = await fixture(() => ({ body: view("t1", { metadata: { stage: "done" } }) }));
    const result = await f.run(["update", "t1", "--metadata", '{"stage":"done"}', "--idempotency-key", "up-1", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen.map((s) => [s.method, s.path, s.body, s.headers["idempotency-key"]])).toEqual([["PATCH", "/studio/v1/threads/t1", { metadata: { stage: "done" } }, "up-1"]]);
    expect(result.stdout).toContain("updated t1");
  });

  it("copy POSTs to the copy route with the name and key, and prints Copied <source> to <copy> with a Next line", async () => {
    const f = await fixture(() => ({ status: 201, body: view("t1-copy") }));
    const result = await f.run(["copy", "t1", "--name", "Try it", "--idempotency-key", "cp-1", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen.map((s) => [s.method, s.path, s.body, s.headers["idempotency-key"]])).toEqual([["POST", "/studio/v1/threads/t1/copy", { name: "Try it" }, "cp-1"]]);
    expect(result.stdout).toBe(`Copied t1 to t1-copy (status: idle)\nNext: omega threads state t1-copy${f.pair}\n`);
  });

  it("copy over the OMEGA_THREADS pair prints a Next line that names the pair", async () => {
    const f = await fixture(() => ({ status: 201, body: view("t1-copy", { status: "busy" }) }));
    vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.tokenFile);
    const result = await f.run(["copy", "t1", "--idempotency-key", "cp-2"]);
    expect([result.code, result.stdout, result.stderr]).toEqual([0,
      "Copied t1 to t1-copy (status: busy)\nNext: omega threads state t1-copy (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)\n", ""]);
  });

  it("copy --json names the source and the copy", async () => {
    const f = await fixture(() => ({ status: 201, body: view("t1-copy") }));
    const result = await f.run(["copy", "t1", "--json", ...f.connect]);
    expect(JSON.parse(result.stdout)).toMatchObject({ copiedFrom: "t1", thread: { id: "t1-copy" } });
    expect(f.seen[0]!.body).toEqual({});
  });

  it("a thread id that already exists is named, with exit 1", async () => {
    const f = await fixture(() => ({ status: 409, body: { error: { code: "thread_exists", message: "The thread id is unavailable" } } }));
    const result = await f.run(["create", "--thread-id", "t1", ...f.connect]);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain("already exists");
  });
});

describe("omega threads delete", () => {
  it("without --yes off a terminal refuses with exit 2 and sends nothing", async () => {
    const f = await fixture();
    const result = await f.run(["delete", "t1", ...f.connect]);
    expect([result.code, result.stdout]).toEqual([2, ""]);
    expect(result.stderr).toBe("error: refusing to delete thread t1 without confirmation (stdin is not a terminal). Re-run with --yes, or with --dry-run to preview.\n");
    expect(f.seen).toEqual([]);
  });

  it("--yes sends one DELETE with the key and says the thread and its runs were deleted", async () => {
    const f = await fixture(() => ({ body: { threadId: "t1", deletedRunIds: ["r1", "r2"], keptRunIds: [] } }));
    const result = await f.run(["delete", "t1", "--yes", "--idempotency-key", "del-1", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen.map((s) => [s.method, s.path, s.headers["idempotency-key"]])).toEqual([["DELETE", "/studio/v1/threads/t1", "del-1"]]);
    expect(result.stdout).toBe("Deleted thread t1 and its 2 runs.\n");
  });

  it("delete says in plain words which runs went, which stayed and why", async () => {
    let answer: { deletedRunIds: string[]; keptRunIds: string[] } = { deletedRunIds: [], keptRunIds: [] };
    const f = await fixture(() => ({ body: { threadId: "t1", ...answer } }));
    const say = async (deletedRunIds: string[], keptRunIds: string[]) => {
      answer = { deletedRunIds, keptRunIds };
      const result = await f.run(["delete", "t1", "--yes", ...f.connect]);
      expect(result.code).toBe(0);
      return result.stdout;
    };
    expect(await say([], [])).toBe("Deleted thread t1; it had no runs.\n");
    expect(await say(["r1"], [])).toBe("Deleted thread t1 and its 1 run.\n");
    expect(await say(["r1", "r2"], ["r3"])).toBe("Deleted thread t1 and 2 of its runs.\n"
      + "1 run kept: it lives in the project's own run store, which Studio does not delete from.\n");
    expect(await say([], ["r1", "r2"])).toBe("Deleted thread t1.\n"
      + "2 runs kept: they live in the project's own run store, which Studio does not delete from.\n");
  });

  it("on a terminal it asks, and a no sends nothing", async () => {
    const f = await fixture();
    const questions: string[] = [];
    const result = await f.run(["delete", "t1", ...f.connect], { interactive: true, confirm: async (q) => { questions.push(q); return false; } });
    expect(result.code).toBe(2);
    expect(questions).toEqual(["Delete thread t1 and its runs?"]);
    expect(f.seen).toEqual([]);
  });

  it("a busy thread's refusal is named, with exit 1, and is not retried", async () => {
    const f = await fixture(() => ({ status: 409, body: { error: { code: "thread_busy", message: "Thread t1 has a run executing" } } }));
    const result = await f.run(["delete", "t1", "--yes", ...f.connect]);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain("Thread t1 is busy");
    expect(f.seen).toHaveLength(1);
  });

  it("--dry-run reads the thread and sends no write", async () => {
    const f = await fixture(() => ({ body: view("t1") }));
    const result = await f.run(["delete", "t1", "--dry-run", ...f.connect]);
    expect(result.code).toBe(0);
    expect(writes(f.seen)).toEqual([]);
    expect(result.stdout).toContain("would delete t1");
  });
});

describe("omega threads prune", () => {
  it("prune of named ids without --yes off a terminal refuses with exit 2 and sends nothing", async () => {
    const f = await fixture();
    const result = await f.run(["prune", "a", "b", ...f.connect]);
    expect([result.code, f.seen]).toEqual([2, []]);
  });

  it("prune ids --dry-run reads which ids the server has, marks the rest, and sends no write", async () => {
    const f = await fixture((s) => s.method === "GET" && s.path === "/studio/v1/threads" ? { body: { threads: [{ id: "a", status: "idle" }], total: 1, nextOffset: null } } : undefined);
    const result = await f.run(["prune", "a", "b", "bad!id", "--dry-run", ...f.connect]);
    expect(result.code).toBe(0);
    expect(writes(f.seen)).toEqual([]);
    expect(f.seen.map((s) => [s.method, s.path, s.search.get("ids"), s.search.get("select")])).toEqual([["GET", "/studio/v1/threads", "a,b", "id,status"]]);
    expect(result.stdout).toContain("would delete a  idle");
    expect(result.stdout).not.toContain("would delete b");
    expect(result.stdout).toContain("not on the server: b");
    expect(result.stdout).toContain("not on the server: bad!id");
    const json = await f.run(["prune", "a", "b", "bad!id", "--dry-run", "--json", ...f.connect]);
    expect(JSON.parse(json.stdout)).toMatchObject({ dryRun: true, strategy: "delete", wouldDelete: ["a"], notFound: ["b", "bad!id"] });
  });

  it("prune with ids sends the strategy delete body with no Idempotency-Key and reports a complete prune", async () => {
    const f = await fixture(() => ({ body: { deleted: [{ threadId: "a", deletedRunIds: [], keptRunIds: [] }, { threadId: "b", deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 2 } }));
    const result = await f.run(["prune", "a", "b", "--yes", "--json", ...f.connect]);
    expect(result.code).toBe(0);
    expect(f.seen.map((s) => [s.method, s.path, s.body, s.headers["idempotency-key"]])).toEqual([["POST", "/studio/v1/threads/prune", { threadIds: ["a", "b"], strategy: "delete" }, undefined]]);
    expect(JSON.parse(result.stdout)).toMatchObject({ deleted: ["a", "b"], skipped: [], prunedCount: 2, complete: true });
  });

  it("prune --older-than lists the old threads and prunes exactly those ids, in batches of 100", async () => {
    const now = Date.parse("2026-11-20T00:00:00Z");
    const old = Array.from({ length: 250 }, (_, i) => view(`old-${i}`, { updatedAt: "2026-10-01T00:00:00Z" }));
    const fresh = [view("new-1", { updatedAt: "2026-11-19T00:00:00Z" })];
    const rows = [...old, ...fresh];
    const f = await fixture((s) => {
      if (s.method === "GET") {
        const offset = Number(s.search.get("offset") ?? "0"), page = rows.slice(offset, offset + 200);
        return { body: { threads: page, total: rows.length, nextOffset: offset + 200 < rows.length ? offset + 200 : null } };
      }
      const ids = (s.body as { threadIds: string[] }).threadIds;
      return { body: { deleted: ids.map((threadId) => ({ threadId, deletedRunIds: [], keptRunIds: [] })), skipped: [], prunedCount: ids.length } };
    });
    const result = await f.run(["prune", "--older-than", "30d", "--status", "idle", "--yes", "--json", ...f.connect], { now: () => now });
    expect(result.code).toBe(0);
    const lists = f.seen.filter((s) => s.method === "GET");
    expect(lists.map((s) => [s.path, s.search.get("sort"), s.search.get("order"), s.search.get("status")])).toEqual([
      ["/studio/v1/threads", "updatedAt", "asc", "idle"], ["/studio/v1/threads", "updatedAt", "asc", "idle"]]);
    const batches = writes(f.seen).map((s) => s.body as { threadIds: string[]; strategy: string; updatedBefore: string });
    expect(batches.map((b) => b.threadIds.length)).toEqual([100, 100, 50]);
    expect(batches.flatMap((b) => b.threadIds)).toEqual(old.map((t) => t.id));
    expect(batches.every((b) => b.strategy === "delete" && b.updatedBefore === "2026-10-21T00:00:00.000Z")).toBe(true);
    expect(JSON.parse(result.stdout)).toMatchObject({ prunedCount: 250, skipped: [] });
  });

  it("prune --older-than --dry-run lists what would go and sends no write", async () => {
    const f = await fixture(() => ({ body: { threads: [view("old-1", { updatedAt: "2026-01-01T00:00:00Z" }), view("new-1", { updatedAt: "2026-11-19T00:00:00Z" })], total: 2, nextOffset: null } }));
    const result = await f.run(["prune", "--older-than", "2026-06-01T00:00:00Z", "--dry-run", ...f.connect]);
    expect(result.code).toBe(0);
    expect(writes(f.seen)).toEqual([]);
    expect(result.stdout).toContain("would delete old-1");
    expect(result.stdout).not.toContain("new-1");
  });

  it("prune --older-than --dry-run ends with the command that deletes them: the same flags, with --yes in place of --dry-run", async () => {
    const now = Date.parse("2026-11-20T00:00:00Z");
    const old = (id: string) => view(id, { updatedAt: "2026-01-01T00:00:00Z" });
    const f = await fixture(() => ({ body: { threads: [old("old-1"), old("old-2"), view("new-1", { updatedAt: "2026-11-19T00:00:00Z" })], total: 3, nextOffset: null } }));
    const flags = await f.run(["prune", "--older-than", "2026-06-01T00:00:00Z", "--dry-run", ...f.connect]);
    expect([flags.code, flags.stdout]).toEqual([0, "would delete old-1\nwould delete old-2\n2 threads would be deleted (dry run: nothing was sent)\n"
      + `To delete them, run: omega threads prune --older-than 2026-06-01T00:00:00Z --yes${f.pair}\n`]);
    vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.tokenFile);
    const environment = await f.run(["prune", "--older-than", "30d", "--status", "idle", "--dry-run"], { now: () => now });
    expect(environment.code).toBe(0);
    expect(environment.stdout.endsWith("\nTo delete them, run: omega threads prune --older-than 30d --status idle --yes (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)\n")).toBe(true);
    expect(writes(f.seen)).toEqual([]);
  });

  it("prune ids --dry-run ends with the command that deletes the ids the server has, and prints no command when nothing would go", async () => {
    const f = await fixture((s) => s.method === "GET" ? { body: { threads: (s.search.get("ids") ?? "").split(",").filter((id) => id !== "gone").map((id) => ({ id, status: "idle" })), total: 1, nextOffset: null } } : undefined);
    const one = await f.run(["prune", "a", "gone", "--dry-run", ...f.connect]);
    expect([one.code, one.stdout]).toEqual([0, "would delete a  idle\nnot on the server: gone\n1 thread would be deleted, 1 not on the server (dry run: nothing was sent)\n"
      + `To delete it, run: omega threads prune a --yes${f.pair}\n`]);
    const none = await f.run(["prune", "gone", "--dry-run", ...f.connect]);
    expect([none.code, none.stdout]).toEqual([0, "not on the server: gone\n0 threads would be deleted, 1 not on the server (dry run: nothing was sent)\n"]);
    expect(writes(f.seen)).toEqual([]);
  });

  it("prune --dry-run whose command would not fit on one line says to repeat it with --yes instead", async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `thread-${i}`);
    const f = await fixture((s) => s.method === "GET" ? { body: { threads: (s.search.get("ids") ?? "").split(",").map((id) => ({ id, status: "idle" })), total: 100, nextOffset: null } } : undefined);
    const result = await f.run(["prune", ...ids, "--dry-run", ...f.connect]);
    expect(result.code).toBe(0);
    expect(result.stdout.endsWith("\n400 threads would be deleted, 0 not on the server (dry run: nothing was sent)\n"
      + "To delete them, run the same command with --yes in place of --dry-run.\n")).toBe(true);
  });

  it("prune --older-than --dry-run that matches nothing prints no command", async () => {
    const f = await fixture(() => ({ body: { threads: [view("new-1", { updatedAt: "2026-11-19T00:00:00Z" })], total: 1, nextOffset: null } }));
    const result = await f.run(["prune", "--older-than", "2026-06-01T00:00:00Z", "--dry-run", ...f.connect]);
    expect([result.code, result.stdout]).toEqual([0, "(no threads match)\n"]);
  });

  it("a skipped busy thread is named and the exit is 1", async () => {
    const f = await fixture(() => ({ body: { deleted: [], skipped: [{ threadId: "a", code: "thread_busy" }], prunedCount: 0 } }));
    const result = await f.run(["prune", "a", "--yes", ...f.connect]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("skipped a  thread_busy");
  });

  it.each([[["prune", "--yes"]], [["prune", "a", "--older-than", "1d", "--yes"]], [["prune", "a", "a", "--yes"]], [["prune", "--older-than", "soon", "--yes"]],
    [["prune", "a", "--status", "idle", "--yes"]], [["prune", "a", "--yes", "--dry-run"]]])("prune usage error %j exits 2 and sends nothing", async (args) => {
    const f = await fixture();
    expect((await f.run([...args, ...f.connect])).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
});

describe("connections, safety and errors", () => {
  it.each([[["create"]], [["update", "t1", "--metadata", "{}"]], [["delete", "t1", "--yes"]], [["prune", "a", "--yes"]], [["copy", "t1"]]])("%j refuses a profile-only connection with exit 2 and no request", async (args) => {
    const f = await fixture();
    const result = await f.run(args);
    expect([result.code, f.seen]).toEqual([2, []]);
    expect(result.stderr).toContain("a profile is never used");
  });

  it("a write may use the OMEGA_THREADS environment pair", async () => {
    const f = await fixture(() => ({ status: 201, body: view("t9") }));
    vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.tokenFile);
    expect((await f.run(["create"])).code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });

  it("a 401 exits 1 and never prints the bearer, even one the server echoes", async () => {
    const f = await fixture((s) => ({ status: 401, body: { error: { code: "unauthorized", message: `bad token ${String(s.headers.authorization)}` } } }));
    const result = await f.run(["create", ...f.connect]);
    expect(result.code).toBe(1);
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
  });

  it("a server that echoes the bearer in an answer is never printed", async () => {
    const f = await fixture(() => ({ body: view("t1", { name: TOKEN, metadata: { [TOKEN]: TOKEN } }) }));
    const result = await f.run(["update", "t1", "--metadata", "{}", "--json", ...f.connect]);
    expect(`${result.stdout}${result.stderr}`).not.toContain(TOKEN);
  });

  it("an unreachable server exits 1 with nothing on stdout", async () => {
    const f = await fixture();
    const result = await f.run(["state", "t1", "--server", "http://127.0.0.1:1", "--token-file", f.tokenFile]);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain("request_failed");
    expect(result.stderr).not.toContain(TOKEN);
  });

  it.each([[["state"]], [["state", "a", "b"]], [["create", "extra"]], [["create", "--if-exists", "raise"]], [["update", "t1"]], [["update", "t1", "--metadata", "[1]"]],
    [["copy", "t1", "--bogus"]], [["delete", "t1", "--yes", "--idempotency-key", "p.v1.x"]],
    [["bogus"]]])("usage error %j exits 2 and sends nothing", async (args) => {
    const f = await fixture();
    const withToken = args.includes("--server") ? [...args, "--token-file", f.tokenFile] : [...args, ...(args[0] === "bogus" ? [] : f.connect)];
    const result = await f.run(withToken);
    expect(result.code).toBe(2);
    expect(f.seen).toEqual([]);
  });
});

describe("review fixes", () => {
  it("a 404 for an unknown checkpoint is not reported as a missing thread", async () => {
    const f = await fixture(() => ({ status: 404, body: { error: { code: "checkpoint_not_found", message: "no such checkpoint" } } }));
    const result = await f.run(["history", "t1", "--before", "BADCP", ...f.connect]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("checkpoint_not_found");
    expect(result.stderr.toLowerCase()).not.toContain("no thread");
  });

  it("the default confirmation asks on standard error, accepts a typed y, and leaves standard output free of the prompt", async () => {
    const f = await fixture(() => ({ body: { threadId: "t1", deletedRunIds: [], keptRunIds: [] } }));
    const input = new PassThrough();
    const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", { value: input, configurable: true });
    try {
      const pending = f.run(["delete", "t1", "--json", ...f.connect], { interactive: true });
      input.write("y\n");
      const result = await pending;
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ deleted: { threadId: "t1" } });
      expect(result.stderr).toContain("Delete thread t1");
      expect(input.isPaused() || input.listenerCount("data") === 0).toBe(true);
    } finally { Object.defineProperty(process, "stdin", original); }
  });
});

describe("threads admin lens fixes", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `t-${i}`);
  const pruneAnswer = (s: Seen) => {
    const threadIds = (s.body as { threadIds: string[] }).threadIds;
    return { body: { deleted: threadIds.map((threadId) => ({ threadId, deletedRunIds: [], keptRunIds: [] })), skipped: [], prunedCount: threadIds.length } };
  };
  const HINT = "tip: add --idempotency-key <k> so a retry cannot create a second thread\n";

  it("prune reports the threads earlier batches deleted when a later batch fails", async () => {
    let batch = 0;
    const f = await fixture((s) => (++batch === 2 ? { status: 500, body: {} } : pruneAnswer(s)));
    const result = await f.run(["prune", ...ids(150), "--yes", ...f.connect]);
    expect(result.code).toBe(1);
    expect(writes(f.seen)).toHaveLength(2);
    expect(result.stdout).toContain("deleted t-0\n");
    expect(result.stdout).toContain("deleted t-99\n");
    expect(result.stdout).not.toContain("deleted t-100\n");
    expect(result.stdout).toContain("batch 2 of 2 failed");
    expect(result.stderr).toContain("error: request_failed:");
    expect(result.stderr).toContain("HTTP 500");
  });

  it("prune --json prints one final document with complete false and the failed batch when batch 2 answers 500", async () => {
    let batch = 0;
    const f = await fixture((s) => (++batch === 2 ? { status: 500, body: {} } : pruneAnswer(s)));
    const result = await f.run(["prune", ...ids(250), "--yes", "--json", ...f.connect]);
    expect(result.code).toBe(1);
    expect(writes(f.seen)).toHaveLength(2);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    const doc = JSON.parse(result.stdout) as { deleted: string[]; skipped: unknown[]; complete: boolean; failedBatch: number; error: string };
    expect(doc.deleted).toEqual(ids(100));
    expect([doc.skipped, doc.complete, doc.failedBatch]).toEqual([[], false, 2]);
    expect(doc.error).toContain("HTTP 500");
  });

  it("prune --older-than asks the list for id and updatedAt only, plus status with --status, and survives full views over 1 MiB", async () => {
    const now = Date.parse("2026-11-20T00:00:00Z");
    const bulky = "x".repeat(6000);
    const f = await fixture((s) => {
      const select = s.search.get("select");
      const rows = Array.from({ length: 200 }, (_, i) => select === null ? view(`old-${i}`, { updatedAt: "2026-10-01T00:00:00Z", metadata: { bulky } })
        : { id: `old-${i}`, updatedAt: "2026-10-01T00:00:00Z", ...(select === "id,updatedAt,status" ? { status: "idle" } : {}) });
      return { body: { threads: rows, total: 200, nextOffset: null } };
    });
    const plain = await f.run(["prune", "--older-than", "30d", "--dry-run", "--json", ...f.connect], { now: () => now });
    const narrowed = await f.run(["prune", "--older-than", "30d", "--status", "idle", "--dry-run", "--json", ...f.connect], { now: () => now });
    expect([plain.code, narrowed.code]).toEqual([0, 0]);
    expect(f.seen.map((s) => s.search.get("select"))).toEqual(["id,updatedAt", "id,updatedAt,status"]);
    expect((JSON.parse(plain.stdout) as { wouldDelete: string[] }).wouldDelete).toHaveLength(200);
  });

  it("prune --older-than drops an id the list returned twice", async () => {
    const now = Date.parse("2026-11-20T00:00:00Z");
    const f = await fixture((s) => {
      if (s.method !== "GET") return pruneAnswer(s);
      return s.search.get("offset") === "0"
        ? { body: { threads: [{ id: "old-1", updatedAt: "2026-10-01T00:00:00Z" }, { id: "old-2", updatedAt: "2026-10-02T00:00:00Z" }], total: 3, nextOffset: 2 } }
        : { body: { threads: [{ id: "old-2", updatedAt: "2026-10-02T00:00:00Z" }, { id: "new-1", updatedAt: "2026-11-19T00:00:00Z" }], total: 3, nextOffset: null } };
    });
    const result = await f.run(["prune", "--older-than", "30d", "--yes", "--json", ...f.connect], { now: () => now });
    expect(result.code).toBe(0);
    expect(writes(f.seen).map((s) => (s.body as { threadIds: string[] }).threadIds)).toEqual([["old-1", "old-2"]]);
  });

  it.each(["200000000d", "36526d"])("prune --older-than %s, beyond 100 years, exits 2 with no request", async (age) => {
    const f = await fixture();
    const result = await f.run(["prune", "--older-than", age, "--yes", ...f.connect]);
    expect([result.code, f.seen]).toEqual([2, []]);
    expect(result.stderr).toContain("at most 100 years");
  });

  it("prune passes receiptFailed through in --json and names it in text", async () => {
    const f = await fixture(() => ({ body: { deleted: [{ threadId: "a", deletedRunIds: [], keptRunIds: [] }, { threadId: "b", deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 2, receiptFailed: ["b"] } }));
    const json = await f.run(["prune", "a", "b", "--yes", "--json", ...f.connect]);
    expect(JSON.parse(json.stdout)).toMatchObject({ deleted: ["a", "b"], receiptFailed: ["b"], complete: true });
    const text = await f.run(["prune", "a", "b", "--yes", ...f.connect]);
    expect(text.stdout).toContain("deleted b  (receipt not written)");
    expect(text.stdout).not.toContain("deleted a  (receipt not written)");
  });

  it("prune refuses --idempotency-key, even one too long to number 11 batches, with exit 2 before any request", async () => {
    const f = await fixture(pruneAnswer);
    const short = await f.run(["prune", "a", "b", "--yes", "--idempotency-key", "pr-1", ...f.connect]);
    const long = await f.run(["prune", ...ids(1100), "--yes", "--idempotency-key", "k".repeat(253), ...f.connect]);
    expect([short.code, long.code]).toEqual([2, 2]);
    expect(f.seen).toEqual([]);
    expect(long.stderr).toContain("--idempotency-key");
  });

  it("prune's usage, help and option row promise no Idempotency-Key for prune", async () => {
    const { THREADS_ADMIN_HELP, THREADS_ADMIN_USAGE, THREADS_HELP } = await import("./threads-admin.js");
    const { OPTION_SOURCES } = await import("./help-option-sources-data.js");
    const pruneLine = THREADS_ADMIN_USAGE.find((usage) => usage.startsWith("omega threads prune "));
    expect(pruneLine).toBeDefined();
    expect(pruneLine).not.toContain("--idempotency-key");
    const pagePrune = THREADS_HELP.split("\n").find((line) => line.startsWith("  omega threads prune "));
    expect(pagePrune).toBeDefined();
    expect(pagePrune).not.toContain("--idempotency-key");
    // The write details live in each write's own --help; the threads page points there.
    expect(THREADS_HELP).not.toContain("makes a repeat safe");
    expect(THREADS_ADMIN_HELP).not.toContain("makes a repeat safe");
    expect(THREADS_ADMIN_HELP).toContain("prune takes no key");
    expect(THREADS_ADMIN_HELP).toContain("can make a second thread");
    const row = JSON.stringify(OPTION_SOURCES.find((source) => source.options.includes("--idempotency-key") && source.families?.includes("threads") === true));
    expect(row).not.toContain("batches");
    expect(row).toContain("not prune");
  });

  it("the rerun tip on create and copy prints only when standard error is a terminal; --json and keyed or named creates print none", async () => {
    const f = await fixture((s) => ({ status: 201, body: view(s.path === "/studio/v1/threads" ? "t-new" : "t1-copy") }));
    const count = (text: string) => text.split(HINT).length - 1;
    const tty = { stderrTerminal: true };
    const create = await f.run(["create", ...f.connect], tty);
    const copy = await f.run(["copy", "t1", ...f.connect], tty);
    const piped = [await f.run(["create", ...f.connect]), await f.run(["copy", "t1", ...f.connect])];
    const quiet = [await f.run(["create", "--json", ...f.connect], tty), await f.run(["copy", "t1", "--json", ...f.connect], tty),
      await f.run(["create", "--idempotency-key", "c-1", ...f.connect], tty), await f.run(["create", "--thread-id", "t-named", ...f.connect], tty),
      await f.run(["copy", "t1", "--idempotency-key", "c-2", ...f.connect], tty)];
    expect([create.code, copy.code, ...piped.map((r) => r.code), ...quiet.map((r) => r.code)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect([create.stderr, copy.stderr]).toEqual([HINT, HINT]);
    expect(piped.map((r) => r.stderr)).toEqual(["", ""]);
    expect(quiet.map((r) => count(r.stderr))).toEqual([0, 0, 0, 0, 0]);
    expect(`${create.stdout}${copy.stdout}`).not.toContain(HINT);
  });

  it("history, update, copy and delete of a missing thread name it and the threads list command", async () => {
    const f = await fixture(() => ({ status: 404, body: { error: { code: "thread_not_found", message: "No thread has the id \"gone\"" } } }));
    const results = [await f.run(["history", "gone", ...f.connect]), await f.run(["update", "gone", "--metadata", "{}", ...f.connect]),
      await f.run(["copy", "gone", ...f.connect], { stderrTerminal: true }), await f.run(["delete", "gone", "--yes", ...f.connect]), await f.run(["delete", "gone", "--dry-run", ...f.connect])];
    expect(results.map((r) => [r.code, r.stdout, r.stderr])).toEqual(Array.from({ length: 5 }, () => [1, "", `error: no thread gone on this server. ${f.listHint()}\n`]));
  });

  it("a delete refused as thread_busy for bridge cleanup shows the server's reason, redacted", async () => {
    const f = await fixture(() => ({ status: 409, body: { error: { code: "thread_busy", message: `Bridge cleanup is busy or unconfirmed; retry deleting the thread ${TOKEN}` } } }));
    const result = await f.run(["delete", "t1", "--yes", ...f.connect]);
    expect([result.code, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain("Thread t1 is busy");
    expect(result.stderr).toContain("Bridge cleanup is busy or unconfirmed; retry deleting the thread");
    expect(result.stderr).not.toContain("a run is executing");
    expect(result.stderr).not.toContain(TOKEN);
  });

  it("create --if-exists do_nothing on an existing thread says it already exists", async () => {
    let status = 200;
    const f = await fixture(() => ({ status, body: view("t1") }));
    const args = ["create", "--thread-id", "t1", "--if-exists", "do_nothing", ...f.connect];
    const text = await f.run(args), json = await f.run([...args, "--json"]);
    status = 201;
    const fresh = await f.run([...args, "--json"]);
    expect([text.code, json.code, fresh.code]).toEqual([0, 0, 0]);
    expect(text.stdout).toBe("exists t1  idle\n");
    expect(JSON.parse(json.stdout)).toMatchObject({ created: false, thread: { id: "t1" } });
    expect(JSON.parse(fresh.stdout)).toMatchObject({ created: true, thread: { id: "t1" } });
  });

  it("state --subgraphs passes subgraphsUnavailable through", async () => {
    const unavailable = { runKind: "omega-agent", reason: "subgraphs unavailable for this run kind" };
    const f = await fixture(() => ({ body: { threadId: "t1", runId: "run-1", state: { runId: "run-1", threadId: "t1", status: "succeeded", checkpointId: "cp-1", values: {}, next: [] },
      subgraphs: [], subgraphsUnavailable: unavailable } }));
    const json = await f.run(["state", "t1", "--subgraphs", "--json", ...f.connect]);
    expect(JSON.parse(json.stdout)).toMatchObject({ subgraphs: [], subgraphsUnavailable: unavailable });
    const text = await f.run(["state", "t1", "--subgraphs", ...f.connect]);
    expect(text.stdout).toContain("subgraphs unavailable for this run kind (omega-agent)");
  });
});

describe("threads admin UX walk 1", () => {
  /**
   * The `omega threads --help` page (UX walk 2, T1): what threads are for, Read / Write / Connection / Examples / Notes / Exit
   * codes, about 30 lines. Every write example runs as written; the write details live in each write's own --help.
   */
  const PAGE = [
    "omega threads — list, inspect and manage threads on a Studio server",
    "A thread keeps one conversation's runs, checkpoints and metadata, so a later run can pick up where it left off.",
    "",
    "Read",
    "  omega threads list [--limit <n>] [--json] [--server <url>] [--token-file <path>]",
    "  omega threads get <threadId> [--json] [--server <url>] [--token-file <path>]",
    "  omega threads count [--json] [--server <url>] [--token-file <path>]",
    "  omega threads state <threadId> [--checkpoint <checkpointId>] [--subgraphs] [--json] [--server <url>] [--token-file <path>]",
    "  omega threads history <threadId> [--limit <n>] [--before <checkpointId>] [--json] [--server <url>] [--token-file <path>]",
    "",
    "Write",
    "  omega threads create [--thread-id <id>] [--metadata <json> | --metadata-file <path>] [--if-exists <raise|do_nothing>]",
    "      [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
    "  omega threads update <threadId> (--metadata <json> | --metadata-file <path>) [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
    "  omega threads copy <threadId> [--name <name>] [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
    "  omega threads delete <threadId> [--yes] [--dry-run] [--idempotency-key <key>] [--json] --server <url> --token-file <path>",
    "  omega threads prune (<threadId>... | --older-than <duration|iso> [--status <status>]) [--dry-run] [--yes] [--json] --server <url> --token-file <path>",
    "",
    "Connection",
    "  Reads: --server/--token-file, else OMEGA_THREADS_SERVER/OMEGA_THREADS_TOKEN_FILE, else the active profile's server and token.",
    "  Writes: --server/--token-file or the OMEGA_THREADS pair only, never a profile. A partial pair fails; sources are never mixed.",
    "",
    "Examples",
    "  omega threads create --idempotency-key first-run --server <url> --token-file <path>",
    "  omega threads update thread_123 --metadata '{\"purpose\":\"demo\"}' --server <url> --token-file <path>",
    "  omega threads prune --older-than 30d --dry-run --server <url> --token-file <path>",
    "",
    "Notes",
    "  list shows at most 50 threads (--limit takes 1 to 200); list and count read only the first server page and take no filters.",
    "  delete and prune ask first on a terminal and need --yes elsewhere; --dry-run sends no write.",
    "  Keys, retries, prune batches and --older-than: run any write with --help, such as omega threads prune --help.",
    "",
    "Exit codes: 0 done · 1 server refused or unreachable, or a prune skipped a thread · 2 bad argument",
    "Every public command: omega help --all"
  ];
  /** What a single action's --help prints after its usage line and a blank line: the connection, every write detail, the exit codes. */
  const ACTION_TAIL = [
    "Connection",
    "  Reads: --server/--token-file, else OMEGA_THREADS_SERVER/OMEGA_THREADS_TOKEN_FILE, else the active profile's server and token.",
    "  Writes: --server/--token-file or the OMEGA_THREADS pair only, never a profile. A partial pair fails; sources are never mixed.",
    "",
    "Details",
    "  list --limit takes 1 to 200. list and count take no filters and read only the first server page (--offset is not supported).",
    "  list shows at most 50 threads in human output. count sends one list request with limit=1 and prints",
    "    the server's total ({\"count\": n} with --json).",
    "  Each write is sent once and never retried. On create, update, delete and copy, --idempotency-key makes",
    "    a repeat with the same key return the first answer. Without a key, a rerun of create without",
    "    --thread-id, or of copy, after a lost answer can make a second thread.",
    "  prune takes no key (the server ignores one there, and a repeated prune skips the threads already gone).",
    "  delete and prune ask first on a terminal and refuse without --yes elsewhere. --dry-run sends no write",
    "    (prune with ids reads which of them the server has).",
    "  update replaces the thread's metadata whole.",
    "  prune takes up to 100 ids per request and runs a longer list in batches; when a batch fails, the threads",
    "    earlier batches deleted or skipped are still printed, then the error, with exit 1.",
    "  --older-than takes a duration of at most 100 years, such as 30d, 12h, 90m or 600s, or an ISO-8601",
    "    instant with a zone.",
    "  Requests time out after 30 s. Each response, and the JSON list output, is bounded to 1 MiB.",
    "",
    "Exit codes: 0 done · 1 server refused or unreachable, or a prune skipped a thread · 2 bad argument",
    "Every public command: omega help --all"
  ];
  const page = `${PAGE.join("\n")}\n`;
  /** The lines from `first` up to (not including) `end`: a section of the page. */
  const section = (first: string, end: string) => PAGE.filter((_, index) => index >= PAGE.indexOf(first) && index < PAGE.indexOf(end));

  it("--json keeps the server's code in front of a missing thread, thread_not_found when the server gives none", async () => {
    let code: string | undefined = "not_found";
    const f = await fixture(() => ({ status: 404, body: { error: code === undefined ? { message: "missing" } : { code, message: "missing" } } }));
    const given = await f.run(["state", "nope", "--json", ...f.connect]);
    code = undefined;
    const none = await f.run(["update", "nope", "--metadata", "{}", "--json", ...f.connect]);
    code = "thread_not_found";
    const named = await f.run(["history", "nope", "--json", ...f.connect]);
    expect([given, none, named].map((r) => [r.code, r.stdout])).toEqual([[1, ""], [1, ""], [1, ""]]);
    expect(given.stderr).toBe(`error: not_found: no thread nope on this server. ${f.listHint()}\n`);
    expect(none.stderr).toBe(`error: thread_not_found: no thread nope on this server. ${f.listHint()}\n`);
    expect(named.stderr).toBe(`error: thread_not_found: no thread nope on this server. ${f.listHint()}\n`);
  });

  it("a missing thread read through the active profile prints a bare list command", async () => {
    const f = await fixture(() => ({ status: 404, body: { error: { code: "thread_not_found", message: "missing" } } }));
    const result = await f.run(["state", "nope"]);
    expect([result.code, result.stdout, result.stderr]).toEqual([1, "", "error: no thread nope on this server. List threads with: omega threads list\n"]);
    expect(result.stderr).not.toContain(TOKEN);
  });

  it("a missing thread read through the OMEGA_THREADS pair prints a bare list command that names the pair, never the masked path", async () => {
    const f = await fixture(() => ({ status: 404, body: { error: { code: "thread_not_found", message: "missing" } } }));
    vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.tokenFile);
    const result = await f.run(["history", "nope"]);
    expect([result.code, result.stdout, result.stderr]).toEqual([1, "",
      "error: no thread nope on this server. List threads with: omega threads list (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)\n"]);
  });

  it("create over the OMEGA_THREADS pair prints a bare Next command that names the pair", async () => {
    const f = await fixture(() => ({ status: 201, body: view("t9") }));
    vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.tokenFile);
    const result = await f.run(["create", "--idempotency-key", "c-9"]);
    expect([result.code, result.stdout, result.stderr]).toEqual([0,
      "Created thread t9 (status: idle)\nNext: omega threads state t9 (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)\n", ""]);
  });

  it("history's more line carries the connection the run used: the flags as given, the OMEGA_THREADS pair by name, nothing for a profile", async () => {
    const f = await fixture(() => ({ body: { order: "newest_first", items: history(2), before: "cp-1" } }));
    const flags = await f.run(["history", "t1", "--limit", "2", ...f.connect]);
    const profile = await f.run(["history", "t1", "--limit", "2"]);
    vi.stubEnv("OMEGA_THREADS_SERVER", f.url); vi.stubEnv("OMEGA_THREADS_TOKEN_FILE", f.tokenFile);
    const environment = await f.run(["history", "t1", "--limit", "2"]);
    expect([flags.code, profile.code, environment.code]).toEqual([0, 0, 0]);
    expect(flags.stdout).toContain(`\nmore: omega threads history t1 --before cp-1${f.pair}\n`);
    expect(profile.stdout).toContain("\nmore: omega threads history t1 --before cp-1\n");
    expect(environment.stdout).toContain("\nmore: omega threads history t1 --before cp-1 (uses OMEGA_THREADS_SERVER / OMEGA_THREADS_TOKEN_FILE)\n");
  });

  it("a token file path with a space is single-quoted in the list command", async () => {
    const f = await fixture(() => ({ status: 404, body: { error: { code: "thread_not_found", message: "missing" } } }));
    const folder = join(f.dir, "my tokens"), spaced = join(folder, "token");
    await mkdir(folder); await writeFile(spaced, TOKEN, { mode: 0o600 });
    const result = await f.run(["state", "nope", "--server", f.url, "--token-file", spaced]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(`error: no thread nope on this server. List threads with: omega threads list --server ${f.url} --token-file '${spaced}'\n`);
  });

  it("--json keeps invalid_request in front of the delete refusal", async () => {
    const f = await fixture();
    const result = await f.run(["delete", "t1", "--json", ...f.connect]);
    expect([result.code, result.stdout, f.seen]).toEqual([2, "", []]);
    expect(result.stderr).toBe("error: invalid_request: refusing to delete thread t1 without confirmation (stdin is not a terminal). Re-run with --yes, or with --dry-run to preview.\n");
  });

  it("omega threads --help, -h, help and bare omega threads print one page that leads with what threads are for, in about 30 lines", async () => {
    await fixture();
    const { THREADS_HELP } = await import("./threads-admin.js");
    expect(THREADS_HELP).toBe(page);
    expect(PAGE.length).toBeLessThanOrEqual(35);
    const { main } = await import("./cli-main.js");
    for (const args of [["threads", "--help"], ["threads", "-h"], ["threads", "help"], ["threads"]]) {
      let out = "", err = "";
      const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => ((out += chunk.toString()), true));
      const ewrite = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((err += chunk.toString()), true));
      const previous = process.exitCode;
      let exit: typeof process.exitCode;
      try { process.exitCode = undefined; await main(args); exit = process.exitCode; }
      finally { write.mockRestore(); ewrite.mockRestore(); process.exitCode = previous; }
      expect([args, exit ?? 0, out, err]).toEqual([args, 0, page, ""]);
    }
  }, 60_000);

  it("every write example on the threads page runs as written: it carries the --server and --token-file pair a write needs", async () => {
    const { THREADS_HELP } = await import("./threads-admin.js");
    const examples = section("Examples", "Notes").filter((row) => row.startsWith("  omega threads "));
    expect(examples.length).toBeGreaterThan(0);
    for (const row of examples) {
      const action = row.split(" ")[4]!;
      if (["create", "update", "delete", "prune", "copy"].includes(action)) expect(row.endsWith(" --server <url> --token-file <path>"), row).toBe(true);
    }
    expect(THREADS_HELP).not.toContain("  omega threads create --idempotency-key first-run\n");
    // No pointer line starts with `omega `: the CLI reference generator reads such a line as a usage entry.
    expect(PAGE.filter((row) => row.trim().startsWith("omega ") && !row.startsWith("  omega threads ") && row !== PAGE[0])).toEqual([]);
  });

  it("every fact the two old help paragraphs gave is on the threads page or in each write's own --help", async () => {
    const { THREADS_ADMIN_HELP, THREADS_ADMIN_USAGE, THREADS_HELP } = await import("./threads-admin.js");
    const { THREADS_COMMAND_USAGE } = await import("./threads-command.js");
    const flat = `${THREADS_HELP}${THREADS_ADMIN_HELP}`.split("\n    ").join(" ");
    for (const fact of [
      "Read\n", "Write\n", "list --limit takes 1 to 200.",
      "else OMEGA_THREADS_SERVER/OMEGA_THREADS_TOKEN_FILE, else the active profile's server and token",
      "or the OMEGA_THREADS pair only, never a profile", "A partial pair fails; sources are never mixed.",
      "list shows at most 50 threads (--limit takes 1 to 200); list and count read only the first server page and take no filters.",
      "run any write with --help, such as omega threads prune --help.",
      "count sends one list request with limit=1 and prints the server's total ({\"count\": n} with --json)",
      "list and count take no filters", "read only the first server page (--offset is not supported)", "at most 50 threads in human output",
      "Each write is sent once and never retried.",
      "On create, update, delete and copy, --idempotency-key makes a repeat with the same key return the first answer.",
      "prune takes no key (the server ignores one there, and a repeated prune skips the threads already gone).",
      "Without a key, a rerun of create without --thread-id, or of copy, after a lost answer can make a second thread.",
      "delete and prune ask first on a terminal and refuse without --yes elsewhere.",
      "--dry-run sends no write (prune with ids reads which of them the server has).",
      "update replaces the thread's metadata whole.",
      "prune takes up to 100 ids per request and runs a longer list in batches; when a batch fails, the threads earlier batches deleted or skipped are still printed, then the error, with exit 1.",
      "--older-than takes a duration of at most 100 years, such as 30d, 12h, 90m or 600s, or an ISO-8601 instant with a zone.",
      "Requests time out after 30 s.", "Each response, and the JSON list output, is bounded to 1 MiB.",
      "Exit codes: 0 done · 1 server refused or unreachable, or a prune skipped a thread · 2 bad argument",
      "Every public command: omega help --all"
    ]) expect(flat, fact).toContain(fact);
    // Read and Write hold exactly the usage lines help --all prints (a long one folded onto a deeper-indented line, which
    // scripts/docs/generate-cli-reference.mjs joins back), and nothing else: no paragraph between usage lines.
    const entries: string[] = [];
    for (const row of [...section("Read", "Write"), ...section("Write", "Connection")].filter((row) => row !== "Read" && row !== "Write" && row !== "")) {
      if (row.startsWith("      ")) { expect(entries.length, row).toBeGreaterThan(0); entries.push(`${entries.pop()!} ${row.trim()}`); }
      else { expect(row.startsWith("  omega threads "), row).toBe(true); entries.push(row.trim()); }
    }
    expect([...entries].sort()).toEqual([...THREADS_COMMAND_USAGE, ...THREADS_ADMIN_USAGE].sort());
    // Help lines stay within the CLI's 160-column help line limit, so nothing is folded on output.
    expect(PAGE.filter((row) => row.length > 160)).toEqual([]);
  });

  it("a single action's --help prints its usage line, a blank line, then the connection, details and exit codes", async () => {
    const { THREADS_ADMIN_HELP, THREADS_ADMIN_USAGE, threadsAdminCommand } = await import("./threads-admin.js");
    // The page's own Connection lines, then every write detail and the footer.
    expect(ACTION_TAIL.filter((_, index) => index < ACTION_TAIL.indexOf("Details"))).toEqual(section("Connection", "Examples"));
    const tail = `${ACTION_TAIL.join("\n")}\n`;
    expect(THREADS_ADMIN_HELP).toBe(tail);
    let out = "";
    const code = await threadsAdminCommand(["delete", "--help"], { stdout: (text) => { out += text; }, stderr: () => undefined });
    expect([code, out]).toEqual([0, `${THREADS_ADMIN_USAGE.find((usage) => usage.startsWith("omega threads delete "))!}\n\n${tail}`]);
  });
});
