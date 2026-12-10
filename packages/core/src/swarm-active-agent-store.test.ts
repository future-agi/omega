import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import * as core from "./index.js";
import type { OmegaAppRunOptions } from "./framework.js";
import type { RunInput, RunOutput } from "./types.js";

interface ActiveAgentRecord { readonly agentId: string; readonly version: number }
interface VersionedStore {
  get(key: string): Promise<string | undefined>;
  getRecord(key: string): Promise<ActiveAgentRecord | undefined>;
  set(key: string, agentId: string, options?: { expectedVersion?: number }): Promise<void>;
}

// Keep the tests-only commit collectable: each named test asserts the missing export.
function exported<T>(name: string): T {
  const value = Object.hasOwn(core, name) ? (core as Record<string, unknown>)[name] : undefined;
  expect(value, `${name} must be exported by @omega/core`).toBeTypeOf("function");
  return value as T;
}
const SqliteStore = () => exported<new (options: { database: DatabaseSync; table?: string }) => VersionedStore>("SqliteSwarmActiveAgentStore");
const FileStore = () => exported<new (options: { directory: string }) => VersionedStore>("FileSwarmActiveAgentStore");
const ConflictError = () => exported<new (...args: never[]) => Error>("SwarmActiveAgentConflictError");

const directories: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) { try { database.close(); } catch { /* already closed */ } }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "omega-swarm-store-"));
  directories.push(directory);
  return directory;
}
function open(file: string): DatabaseSync {
  const database = new DatabaseSync(file);
  databases.push(database);
  return database;
}

function key(sessionId: string, scopes: { orgId?: string; workspaceId?: string; userId?: string } = {}) {
  return JSON.stringify(["omega-swarm/v1", scopes.orgId ?? null, scopes.workspaceId ?? null, scopes.userId ?? null, sessionId]);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A router that answers as `agentId` after `gate` opens, so both turns read before either writes. */
function router(agentId: string, gate: Promise<void>, started: () => void) {
  return async (_input: RunInput["input"], options: OmegaAppRunOptions): Promise<RunOutput> => {
    started();
    await gate;
    return { agentId, text: `${agentId} via ${String(options.agentId)}`, messages: [] } as unknown as RunOutput;
  };
}

async function twoStores(kind: "sqlite" | "file"): Promise<[VersionedStore, VersionedStore]> {
  const directory = await scratch();
  if (kind === "file") {
    const Store = FileStore();
    return [new Store({ directory }), new Store({ directory })];
  }
  const Store = SqliteStore();
  const file = join(directory, "swarm.db");
  return [new Store({ database: open(file) }), new Store({ database: open(file) })];
}

describe("SqliteSwarmActiveAgentStore", () => {
  it("creates its schema on open and persists the active agent across database handles", async () => {
    const Store = SqliteStore();
    const file = join(await scratch(), "swarm.db");
    const first = new Store({ database: open(file) });
    const tables = open(file).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
    expect(tables.map((table) => table.name)).toContain("omega_swarm_active_agents");
    expect(await first.get(key("s1"))).toBeUndefined();
    expect(await first.getRecord(key("s1"))).toBeUndefined();
    await first.set(key("s1"), "billing");
    const reopened = new Store({ database: open(file) });
    expect(await reopened.get(key("s1"))).toBe("billing");
    expect(await reopened.getRecord(key("s1"))).toEqual({ agentId: "billing", version: 1 });
    await reopened.set(key("s1"), "refunds", { expectedVersion: 1 });
    expect(await first.getRecord(key("s1"))).toEqual({ agentId: "refunds", version: 2 });
  });

  it("refuses an invalid table name and an invalid expectedVersion", async () => {
    const Store = SqliteStore();
    const database = open(join(await scratch(), "swarm.db"));
    expect(() => new Store({ database, table: "x; DROP TABLE y" })).toThrow(TypeError);
    const store = new Store({ database });
    await expect(store.set(key("s1"), "billing", { expectedVersion: -1 })).rejects.toThrow(TypeError);
    await expect(store.set(key("s1"), "billing", { expectedVersion: 1.5 })).rejects.toThrow(TypeError);
    await expect(store.set(key("s1"), "", {})).rejects.toThrow(TypeError);
    expect(await store.getRecord(key("s1"))).toBeUndefined();
  });

  it("keeps tenants that share a session id in separate rows", async () => {
    const [store] = await twoStores("sqlite");
    await store.set(key("shared", { orgId: "acme" }), "billing");
    await store.set(key("shared", { orgId: "globex" }), "refunds");
    expect(await store.get(key("shared", { orgId: "acme" }))).toBe("billing");
    expect(await store.get(key("shared", { orgId: "globex" }))).toBe("refunds");
    expect(await store.get(key("shared"))).toBeUndefined();
    expect(await store.get(key("shared", { orgId: "acme", userId: "u1" }))).toBeUndefined();
  });
});

describe.each(["sqlite", "file"] as const)("optimistic concurrency on the %s store", (kind) => {
  it("two store instances on one backing store: exactly one versioned hand-off wins, the other gets the typed conflict", async () => {
    const Conflict = ConflictError();
    const [left, right] = await twoStores(kind);
    expect(await left.getRecord(key("s1"))).toBeUndefined();
    expect(await right.getRecord(key("s1"))).toBeUndefined();
    const results = await Promise.allSettled([
      left.set(key("s1"), "billing", { expectedVersion: 0 }),
      right.set(key("s1"), "refunds", { expectedVersion: 0 })
    ]);
    const won = results.filter((result) => result.status === "fulfilled");
    const lost = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(Conflict);
    expect(lost[0]!.reason).toMatchObject({ name: "SwarmActiveAgentConflictError", code: "swarm_active_agent_conflict", expectedVersion: 0, actualVersion: 1 });
    const winner = results[0]!.status === "fulfilled" ? "billing" : "refunds";
    expect(await left.getRecord(key("s1"))).toEqual({ agentId: winner, version: 1 });
    expect(await right.get(key("s1"))).toBe(winner);
  });

  it("a stale expectedVersion is refused and leaves the record unchanged; an unversioned set still bumps the version", async () => {
    const Conflict = ConflictError();
    const [left, right] = await twoStores(kind);
    await left.set(key("s1"), "billing");
    await right.set(key("s1"), "refunds", { expectedVersion: 1 });
    await expect(left.set(key("s1"), "support", { expectedVersion: 1 })).rejects.toBeInstanceOf(Conflict);
    await expect(left.set(key("s1"), "support", { expectedVersion: 0 })).rejects.toBeInstanceOf(Conflict);
    expect(await left.getRecord(key("s1"))).toEqual({ agentId: "refunds", version: 2 });
    await left.set(key("s1"), "support");
    expect(await right.getRecord(key("s1"))).toEqual({ agentId: "support", version: 3 });
  });
});

describe("FileSwarmActiveAgentStore versions", () => {
  it("reads a record written before versions as version 1 and leaves no lock or temporary files behind", async () => {
    const Store = FileStore();
    const directory = await scratch();
    const file = join(directory, `${createHash("sha256").update(key("legacy")).digest("hex")}.json`);
    await writeFile(file, JSON.stringify({ activeAgent: "billing" }), { mode: 0o600 });
    const store = new Store({ directory });
    expect(await store.getRecord(key("legacy"))).toEqual({ agentId: "billing", version: 1 });
    await store.set(key("legacy"), "refunds", { expectedVersion: 1 });
    expect(await store.getRecord(key("legacy"))).toEqual({ agentId: "refunds", version: 2 });
    expect(await store.get(key("legacy"))).toBe("refunds");
    expect(await readdir(directory)).toEqual([`${createHash("sha256").update(key("legacy")).digest("hex")}.json`]);
  });
});

describe("FileSwarmActiveAgentStore unreadable records", () => {
  it("rejects a write when an existing record cannot be read, instead of resetting its version", async () => {
    const Conflict = ConflictError();
    const Store = FileStore();
    const directory = await scratch();
    // A directory at the record path makes every read fail with EISDIR (an I/O error, not a missing file).
    await mkdir(join(directory, `${createHash("sha256").update(key("s1")).digest("hex")}.json`));
    const store = new Store({ directory });
    await expect(store.getRecord(key("s1"))).rejects.toMatchObject({ code: "EISDIR" });
    const failure = await store.set(key("s1"), "billing", { expectedVersion: 0 }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(Conflict);
    expect((failure as NodeJS.ErrnoException).code).toBe("EISDIR");
    await expect(store.set(key("s1"), "billing")).rejects.toMatchObject({ code: "EISDIR" });
  });
});

describe("FileSwarmActiveAgentStore unreadable records refuse the turn", () => {
  it("a turn whose record cannot be read is refused before it runs", async () => {
    const Store = FileStore();
    const directory = await scratch();
    await mkdir(join(directory, `${createHash("sha256").update(key("s1")).digest("hex")}.json`));
    let runs = 0;
    const swarm = core.createSwarmSession({
      run: async () => { runs += 1; return { agentId: "billing", text: "ok", messages: [] } as unknown as RunOutput; },
      store: new Store({ directory }),
      defaultAgent: "main",
      agents: ["main", "billing"]
    });
    await expect(swarm.run("hi", { sessionId: "s1" })).rejects.toMatchObject({ code: "EISDIR" });
    expect(runs).toBe(0);
  });
});

describe("SqliteSwarmActiveAgentStore invalid rows", () => {
  it.each([["a zero version", 0], ["a negative version", -3], ["a fractional version", 1.5], ["a text version", "two"]] as const)(
    "a row with %s is an error, not an absent record, and a versioned write cannot reset it",
    async (_label, version) => {
      const Store = SqliteStore();
      const database = open(join(await scratch(), "swarm.db"));
      const store = new Store({ database });
      const sessionKey = createHash("sha256").update(key("s1")).digest("hex");
      database.prepare(`INSERT INTO "omega_swarm_active_agents" ("session_key", "agent_id", "version", "updated_at") VALUES (?, ?, ?, ?)`)
        .run(sessionKey, "billing", version, new Date().toISOString());
      await expect(store.getRecord(key("s1"))).rejects.toThrow(/invalid/i);
      await expect(store.set(key("s1"), "refunds", { expectedVersion: 0 })).rejects.toThrow(/invalid/i);
      const row = database.prepare(`SELECT "agent_id", "version" FROM "omega_swarm_active_agents" WHERE "session_key" = ?`).get(sessionKey) as { agent_id: string; version: unknown };
      expect(row).toEqual({ agent_id: "billing", version });
      // An unconditional write is the repair path: it replaces the row at version 1.
      await store.set(key("s1"), "refunds");
      expect(await store.getRecord(key("s1"))).toEqual({ agentId: "refunds", version: 1 });
    }
  );
});

describe("FileSwarmActiveAgentStore across threads", () => {
  it("parallel writers in separate workers: exactly one versioned write wins, the rest get the typed conflict, and the record is {winner, v1}", async () => {
    const Store = FileStore();
    const directory = await scratch();
    const writers = 6;
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const source = new URL("./swarm.ts", import.meta.url).href;
    // Each worker loads its own copy of the module, so only a cross-process lock can serialise them.
    const code = `
      const { parentPort, workerData } = require("node:worker_threads");
      // swarm.ts imports "./framework.js"-style specifiers, so register tsx in this thread to map them to .ts.
      import("tsx/esm/api").then((api) => { api.register(); return import(workerData.source); }).then(async ({ FileSwarmActiveAgentStore }) => {
        const store = new FileSwarmActiveAgentStore({ directory: workerData.directory });
        const barrier = workerData.barrier;
        Atomics.add(barrier, 0, 1);
        Atomics.notify(barrier, 0);
        for (let seen = Atomics.load(barrier, 0); seen < workerData.writers; seen = Atomics.load(barrier, 0)) Atomics.wait(barrier, 0, seen, 50);
        try {
          await store.set(workerData.key, workerData.agent, { expectedVersion: 0 });
          parentPort.postMessage({ ok: true, agent: workerData.agent });
        } catch (error) {
          parentPort.postMessage({ ok: false, name: error && error.name, message: String(error && error.message) });
        }
      }, (error) => parentPort.postMessage({ ok: false, name: "LoadError", message: String(error && error.message) }));
    `;
    const outcomes = await Promise.all(Array.from({ length: writers }, (_, index) => new Promise<{ ok: boolean; agent?: string; name?: string; message?: string }>((resolve, reject) => {
      const worker = new Worker(code, {
        eval: true,
        workerData: { source, directory, key: key("s1"), agent: `agent-${index}`, barrier, writers }
      });
      worker.once("message", (message) => { resolve(message); void worker.terminate(); });
      worker.once("error", reject);
    })));
    const winners = outcomes.filter((outcome) => outcome.ok);
    expect(winners, JSON.stringify(outcomes)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok).map((outcome) => outcome.name)).toEqual(Array(writers - 1).fill("SwarmActiveAgentConflictError"));
    expect(await new Store({ directory }).getRecord(key("s1"))).toEqual({ agentId: winners[0]!.agent, version: 1 });
    expect(await readdir(directory)).toEqual([`${createHash("sha256").update(key("s1")).digest("hex")}.json`]);
  }, 60_000);
});

describe("SqliteSwarmActiveAgentStore across threads", () => {
  it("parallel writers on separate connections: exactly one versioned write wins, every other gets the typed conflict", async () => {
    SqliteStore();
    const file = join(await scratch(), "swarm.db");
    new (SqliteStore())({ database: open(file) });
    const writers = 6;
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const source = new URL("./swarm-active-agent-store.ts", import.meta.url).href;
    // Each worker opens its own connection, waits until all are ready, then writes at once.
    const code = `
      const { parentPort, workerData } = require("node:worker_threads");
      const { DatabaseSync } = require("node:sqlite");
      import(workerData.source).then(async ({ SqliteSwarmActiveAgentStore }) => {
        const database = new DatabaseSync(workerData.file, { timeout: 10000 });
        const store = new SqliteSwarmActiveAgentStore({ database });
        const barrier = workerData.barrier;
        Atomics.add(barrier, 0, 1);
        Atomics.notify(barrier, 0);
        for (let seen = Atomics.load(barrier, 0); seen < workerData.writers; seen = Atomics.load(barrier, 0)) Atomics.wait(barrier, 0, seen, 50);
        try {
          await store.set(workerData.key, workerData.agent, { expectedVersion: 0 });
          parentPort.postMessage({ ok: true, agent: workerData.agent });
        } catch (error) {
          parentPort.postMessage({ ok: false, name: error && error.name, message: String(error && error.message) });
        } finally {
          database.close();
        }
      }, (error) => parentPort.postMessage({ ok: false, name: "LoadError", message: String(error && error.message) }));
    `;
    const outcomes = await Promise.all(Array.from({ length: writers }, (_, index) => new Promise<{ ok: boolean; agent?: string; name?: string; message?: string }>((resolve, reject) => {
      const worker = new Worker(code, {
        eval: true,
        execArgv: ["--experimental-transform-types", "--no-warnings"],
        workerData: { source, file, key: key("s1"), agent: `agent-${index}`, barrier, writers }
      });
      worker.once("message", (message) => { resolve(message); void worker.terminate(); });
      worker.once("error", reject);
    })));
    const winners = outcomes.filter((outcome) => outcome.ok);
    expect(winners, JSON.stringify(outcomes)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok).map((outcome) => outcome.name)).toEqual(Array(writers - 1).fill("SwarmActiveAgentConflictError"));
    expect(await new (SqliteStore())({ database: open(file) }).getRecord(key("s1"))).toEqual({ agentId: winners[0]!.agent, version: 1 });
  }, 30_000);
});

describe.each(["sqlite", "file"] as const)("createSwarmSession over two %s store instances", (kind) => {
  function sessions(stores: [VersionedStore, VersionedStore], targets: [string, string]) {
    const gate = deferred();
    let startedCount = 0;
    const bothStarted = deferred();
    const started = () => { startedCount += 1; if (startedCount === 2) bothStarted.resolve(); };
    const swarms = stores.map((store, index) => core.createSwarmSession({
      run: router(targets[index]!, gate.promise, started),
      store,
      defaultAgent: "main",
      agents: ["main", "billing", "refunds"]
    }));
    return { swarms, gate, bothStarted };
  }

  it("a concurrent hand-off from two processes: exactly one turn persists, the other surfaces the typed conflict", async () => {
    const Conflict = ConflictError();
    const stores = await twoStores(kind);
    const { swarms, gate, bothStarted } = sessions(stores, ["billing", "refunds"]);
    const turns = swarms.map((swarm) => swarm.run("hi", { sessionId: "s1", orgId: "acme" }));
    await bothStarted.promise;
    gate.resolve();
    const results = await Promise.allSettled(turns);
    const won = results.filter((result): result is PromiseFulfilledResult<RunOutput> => result.status === "fulfilled");
    const lost = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(Conflict);
    expect(await stores[0].getRecord(key("s1", { orgId: "acme" }))).toEqual({ agentId: won[0]!.value.agentId, version: 1 });
  });

  it("re-reads once after a conflict and resolves when the other writer saved the same agent", async () => {
    const stores = await twoStores(kind);
    const { swarms, gate, bothStarted } = sessions(stores, ["billing", "billing"]);
    const turns = swarms.map((swarm) => swarm.run("hi", { sessionId: "s1" }));
    await bothStarted.promise;
    gate.resolve();
    const outputs = await Promise.all(turns);
    expect(outputs.map((output) => output.agentId)).toEqual(["billing", "billing"]);
    expect(await stores[1].getRecord(key("s1"))).toEqual({ agentId: "billing", version: 1 });
  });

  it("the conflict carries the completed turn's output and both agent ids; each run ran once and getRecord was read once plus once after the conflict", async () => {
    const Conflict = ConflictError();
    const stores = await twoStores(kind);
    const reads = [0, 0];
    const counted = stores.map((store, index) => ({
      get: (k: string) => store.get(k),
      getRecord: (k: string) => { reads[index]! += 1; return store.getRecord(k); },
      set: (k: string, agentId: string, options?: { expectedVersion?: number }) => store.set(k, agentId, options)
    }));
    const gate = deferred();
    const bothStarted = deferred();
    const runs = [0, 0];
    const targets = ["billing", "refunds"];
    const swarms = counted.map((store, index) => core.createSwarmSession({
      run: async (_input, options) => {
        runs[index]! += 1;
        if (runs[0]! + runs[1]! === 2) bothStarted.resolve();
        await gate.promise;
        return { agentId: targets[index]!, text: `${targets[index]} via ${String(options.agentId)}`, messages: [] } as unknown as RunOutput;
      },
      store,
      defaultAgent: "main",
      agents: ["main", "billing", "refunds"]
    }));
    const turns = swarms.map((swarm) => swarm.run("hi", { sessionId: "s1" }));
    await bothStarted.promise;
    gate.resolve();
    const results = await Promise.allSettled(turns);
    const loser = results.findIndex((result) => result.status === "rejected");
    expect(loser).toBeGreaterThanOrEqual(0);
    const winner = 1 - loser;
    const reason = (results[loser] as PromiseRejectedResult).reason as Record<string, unknown>;
    expect(reason).toBeInstanceOf(Conflict);
    expect(reason.attemptedAgentId).toBe(targets[loser]);
    expect(reason.currentAgentId).toBe(targets[winner]);
    expect(reason.output).toMatchObject({ agentId: targets[loser], text: `${targets[loser]} via main` });
    expect(Object.hasOwn(reason, "record")).toBe(false);
    expect(runs).toEqual([1, 1]);
    expect(reads[winner]).toBe(1);
    expect(reads[loser]).toBe(2);
  });

  it("a turn that ends on the agent it started from does not write, so a concurrent switch is not fought over", async () => {
    const stores = await twoStores(kind);
    await stores[0].set(key("s1"), "billing");
    let writes = 0;
    const counted = {
      get: (k: string) => stores[0].get(k),
      getRecord: (k: string) => stores[0].getRecord(k),
      set: async (k: string, agentId: string, options?: { expectedVersion?: number }) => { writes += 1; await stores[0].set(k, agentId, options); }
    };
    const swarm = core.createSwarmSession({
      run: async (_input, options) => {
        // Another process switches the session while this turn stays on billing.
        await stores[1].set(key("s1"), "refunds", { expectedVersion: 1 });
        return { agentId: String(options.agentId), text: "ok", messages: [] } as unknown as RunOutput;
      },
      store: counted,
      defaultAgent: "main",
      agents: ["main", "billing", "refunds"]
    });
    await expect(swarm.run("hi", { sessionId: "s1" })).resolves.toMatchObject({ agentId: "billing" });
    expect(writes).toBe(0);
    expect(await stores[1].getRecord(key("s1"))).toEqual({ agentId: "refunds", version: 2 });
  });

  it("a later turn starts at the persisted agent and writes against its version", async () => {
    const stores = await twoStores(kind);
    const seen: string[] = [];
    const swarm = core.createSwarmSession({
      run: async (_input, options) => {
        seen.push(String(options.agentId));
        return { agentId: seen.length === 1 ? "billing" : "refunds", text: "ok", messages: [] } as unknown as RunOutput;
      },
      store: stores[0],
      defaultAgent: "main",
      agents: ["main", "billing", "refunds"]
    });
    await swarm.run("one", { sessionId: "s1" });
    await swarm.run("two", { sessionId: "s1" });
    expect(seen).toEqual(["main", "billing"]);
    expect(await stores[1].getRecord(key("s1"))).toEqual({ agentId: "refunds", version: 2 });
  });

  it("isolates tenants that share a session id", async () => {
    const stores = await twoStores(kind);
    const swarm = core.createSwarmSession({
      run: async (_input, options) => ({ agentId: options.orgId === "acme" ? "billing" : "refunds", text: "ok", messages: [] }) as unknown as RunOutput,
      store: stores[0],
      defaultAgent: "main",
      agents: ["main", "billing", "refunds"]
    });
    await swarm.run("hi", { sessionId: "shared", orgId: "acme" });
    await swarm.run("hi", { sessionId: "shared", orgId: "globex" });
    expect(await stores[1].get(key("shared", { orgId: "acme" }))).toBe("billing");
    expect(await stores[1].get(key("shared", { orgId: "globex" }))).toBe("refunds");
    expect(await stores[1].get(key("shared"))).toBeUndefined();
  });
});

describe("createSwarm with a versioned store", () => {
  it("surfaces the typed conflict when another writer moved the session during the run", async () => {
    const Conflict = ConflictError();
    const [store, other] = await twoStores("sqlite");
    const provider = { id: "scripted", supports: ["text"], async generate() {
      // Another process hands the same session off while this run is in flight.
      await other.set(key("s1"), "B");
      return { content: "done" };
    } };
    const swarm = core.createSwarm({
      agents: [
        { id: "A", name: "A", instructions: "A", model: "scripted", tools: [] },
        { id: "B", name: "B", instructions: "B", model: "scripted", tools: [] }
      ],
      defaultAgent: "A",
      app: { providers: [provider as never], autoTracing: false },
      activeAgentStore: store as never
    });
    const failure = await swarm.run({ input: "hi", sessionId: "s1" }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Conflict);
    expect(failure).toMatchObject({ attemptedAgentId: "A", currentAgentId: "B", output: { agentId: "A", content: "done", activeAgent: "A" } });
    expect(await store.getRecord(key("s1"))).toEqual({ agentId: "B", version: 1 });
  });
});

describe("a failing re-read after a versioned-write conflict", () => {
  // A versioned store: the start-of-turn read finds nothing, the write loses to another writer, and the
  // re-read after the conflict fails (a file store's non-ENOENT read error, a malformed SQLite row).
  function failingReread() {
    const Conflict = ConflictError() as unknown as new (expected: number, actual: number) => Error;
    let reads = 0;
    const store = {
      get: async () => undefined,
      getRecord: async () => {
        reads += 1;
        if (reads > 1) throw new Error("active agent record unreadable");
        return undefined;
      },
      set: async () => { throw new Conflict(0, 1); }
    };
    return { store, reads: () => reads };
  }

  it("createSwarmSession rejects with the conflict carrying the completed turn's output, not the re-read error", async () => {
    const Conflict = ConflictError();
    const { store, reads } = failingReread();
    let runs = 0;
    const swarm = core.createSwarmSession({
      run: async () => { runs += 1; return { agentId: "billing", text: "refund issued", messages: [] } as unknown as RunOutput; },
      store,
      defaultAgent: "main",
      agents: ["main", "billing"]
    });
    const failure = await swarm.run("hi", { sessionId: "s1" }).then(() => undefined, (error: unknown) => error) as Record<string, unknown>;
    expect(failure).toBeInstanceOf(Conflict);
    expect(failure).toMatchObject({ code: "swarm_active_agent_conflict", expectedVersion: 0, actualVersion: 1, attemptedAgentId: "billing" });
    expect(failure.currentAgentId).toBeUndefined();
    expect(failure.output).toMatchObject({ agentId: "billing", text: "refund issued" });
    expect(runs).toBe(1);
    expect(reads()).toBe(2);
  });

  it("createSwarm rejects with the conflict carrying the completed turn's output, not the re-read error", async () => {
    const Conflict = ConflictError();
    const { store, reads } = failingReread();
    const provider = { id: "scripted", supports: ["text"], async generate() { return { content: "done" }; } };
    const swarm = core.createSwarm({
      agents: [
        { id: "A", name: "A", instructions: "A", model: "scripted", tools: [] },
        { id: "B", name: "B", instructions: "B", model: "scripted", tools: [] }
      ],
      defaultAgent: "A",
      app: { providers: [provider as never], autoTracing: false },
      activeAgentStore: store as never
    });
    const failure = await swarm.run({ input: "hi", sessionId: "s1" }).then(() => undefined, (error: unknown) => error) as Record<string, unknown>;
    expect(failure).toBeInstanceOf(Conflict);
    expect(failure).toMatchObject({ attemptedAgentId: "A", output: { agentId: "A", content: "done", activeAgent: "A" } });
    expect(failure.currentAgentId).toBeUndefined();
    expect(reads()).toBe(2);
  });
});
