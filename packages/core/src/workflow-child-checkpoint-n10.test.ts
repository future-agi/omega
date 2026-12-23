// The child checkpoint store under load and failure: on every built-in store the counted work of a child's history (see `moved`) grows
// with its checkpoints, and that of a run's steps after a finished child with its steps; a store that is busy or broken does not fail
// the run, several processes open one fresh SQLite file at once, an item index must be a whole number, and a stateless child keeps the
// chain that lets its descendants be deleted.
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type JsonObject
} from "./index.js";

/**
 * The work that is counted. `bytes`: file contents read, written or copied through `node:fs/promises` and its file handles, the values
 * that go in and out of SQLite, and the pages SQLite writes. `copied`: the text `JSON.stringify` makes and the size of what
 * `structuredClone` copies, in the runner and the stores alike.
 *
 * Not counted: a copy made in any other way (a spread or `slice` of a list, a recursive copy such as the runner's own of a step's
 * output), files read or written through `node:fs` or a stream, rows SQLite reads inside a statement without returning them, and time.
 */
const moved = vi.hoisted(() => ({ bytes: 0, copied: 0 }));
const countBytes = vi.hoisted(() => (value: unknown): void => {
  if (typeof value === "string") moved.bytes += Buffer.byteLength(value);
  else if (value instanceof Uint8Array) moved.bytes += value.byteLength;
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => { const data = await fs.readFile(...args); countBytes(data); return data; },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => { countBytes(args[1]); return fs.writeFile(...args); },
    appendFile: async (...args: Parameters<typeof fs.appendFile>) => { countBytes(args[1]); return fs.appendFile(...args); },
    copyFile: async (...args: Parameters<typeof fs.copyFile>) => { moved.bytes += (await fs.stat(args[0])).size; return fs.copyFile(...args); },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      const methods = handle as unknown as Record<string, (...given: unknown[]) => Promise<unknown>>;
      for (const name of ["read", "readFile", "write", "writeFile", "appendFile"]) {
        const call = methods[name]!.bind(handle);
        methods[name] = async (...given) => {
          const result = await call(...given);
          const { bytesRead, bytesWritten } = (result ?? {}) as { bytesRead?: number; bytesWritten?: number };
          moved.bytes += bytesRead ?? bytesWritten ?? 0;
          countBytes(name === "readFile" ? result : name === "writeFile" || name === "appendFile" ? given[0] : undefined);
          return result;
        };
      }
      return handle;
    }
  };
});

type Entry = { childRunId: string; workflowId: string; parentRunId: string; nodeId: string; itemIndex?: number; checkpoints: AgentWorkflowCheckpoint[] };
type ChildStore = {
  recordChild(entry: Entry): Promise<void>;
  appendChildCheckpoints?(entry: Omit<Entry, "checkpoints">, checkpoints: AgentWorkflowCheckpoint[]): Promise<void>;
  linkCheckpoints(parentRunId: string, checkpoints: Array<{ checkpointId: string; links: Array<{ nodeId: string; itemIndex?: number; childRunId: string }> }>): Promise<void>;
  childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]>;
  childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined>;
  deleteRun(runId: string): Promise<void>;
  size(): Promise<number>;
};
type Statement = { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] };
type Database = { exec(sql: string): void; prepare(sql: string): Statement };
const exported = core as unknown as {
  InMemoryWorkflowChildCheckpointStore: new () => ChildStore;
  FileWorkflowChildCheckpointStore: new (file: string) => ChildStore;
  SqliteWorkflowChildCheckpointStore: new (db: unknown) => ChildStore;
};
const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => Database };
const scratch = await mkdtemp(path.join(tmpdir(), "omega-child-store-n10-"));
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });
let counter = 0;
const noPages = async (): Promise<void> => undefined;
let countPages = noPages;
/**
 * A SQLite database that counts the bytes of the values bound to its statements and of the rows they return. Its write-ahead log is never
 * folded back, so it holds every page a statement wrote, also the pages of a row that a statement rewrites inside SQL: `countPages` adds it.
 */
function countedDatabase(): Database {
  const file = path.join(scratch, `counted-${counter += 1}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA synchronous = OFF");
  countPages = async () => { moved.bytes += (await stat(`${file}-wal`)).size; };
  const countRow = (row: unknown): void => Object.values(row ?? {}).forEach(countBytes);
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql);
      return {
        run: (...params) => { params.forEach(countBytes); return statement.run(...params); },
        get: (...params) => { params.forEach(countBytes); const row = statement.get(...params); countRow(row); return row; },
        all: (...params) => { params.forEach(countBytes); const rows = statement.all(...params); rows.forEach(countRow); return rows; }
      };
    }
  };
}
/** Each store, and how many times a run of `chain` reads or writes the bytes of its child's history there, whatever its length. */
const STORES = ([
  ["in-memory", () => new exported.InMemoryWorkflowChildCheckpointStore(), 0],
  // One append; then the journal is read for the finished entry and the file written, and both once more when the run ends.
  ["file", () => new exported.FileWorkflowChildCheckpointStore(path.join(scratch, `store-${counter += 1}.json`)), 5],
  // One row for each checkpoint and one for the finished entry, bound and then written as pages.
  ["sqlite", () => new exported.SqliteWorkflowChildCheckpointStore(countedDatabase()), 5]
  // Each new store sets `countPages` for itself, whatever store the case before it made.
] as ReadonlyArray<readonly [name: string, make: () => ChildStore, passes: number]>).map(([name, make, passes]) => [name, () => { countPages = noPages; return make(); }, passes] as const);

/** A workflow of `steps` supersteps in a line, after a step that runs `child` when one is given. */
function line(id: string, steps: number, child?: AgentWorkflow): AgentWorkflow {
  const nodes: AgentWorkflow["nodes"] = [{ id: "in", kind: "input" }];
  const edges: AgentWorkflow["edges"] = [];
  let previous = "in";
  if (child !== undefined) {
    nodes.push({ id: "kid", kind: "workflow", config: { workflow: child as unknown as JsonObject, inputFrom: "input" } });
    edges.push({ id: "first", source: previous, target: "kid" });
    previous = "kid";
  }
  for (let index = 1; index <= steps; index += 1) {
    nodes.push({ id: `s${index}`, kind: "decision", config: { input: { n: index } } });
    edges.push({ id: `e${index}`, source: previous, target: `s${index}` });
    previous = `s${index}`;
  }
  nodes.push({ id: "out", kind: "output", config: { inputFrom: "input" } });
  edges.push({ id: "last", source: previous, target: "out" });
  return { id, name: id, entryNodeIds: ["in"], outputNodeId: "out", nodes, edges };
}
/** A child with `steps` supersteps, nested once: the parent holds one child whose history has about `steps` checkpoints. */
const chain = (steps: number): AgentWorkflow => line("top", 0, line("chain", steps));
const runnerOf = (options: Record<string, unknown>) => new AgentWorkflowRunner({
  runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }), maxSupersteps: 2000, ...options
} as ConstructorParameters<typeof AgentWorkflowRunner>[0]);

/** Runs `workflow` with `childCheckpoints` and returns the run with the work it cost. */
async function counted(childCheckpoints: Partial<ChildStore>, workflow: AgentWorkflow): Promise<{ run: AgentWorkflowRunOutput; bytes: number; copied: number }> {
  const { stringify } = JSON;
  const clone = globalThis.structuredClone;
  const sized = (text: string | undefined) => { moved.copied += text?.length ?? 0; return text!; };
  const spies = [
    vi.spyOn(JSON, "stringify").mockImplementation((...args: unknown[]) => sized(stringify(...args as Parameters<typeof stringify>))),
    vi.spyOn(globalThis, "structuredClone").mockImplementation((value, options) => { sized(stringify(value)); return clone(value, options); })
  ];
  moved.bytes = 0;
  moved.copied = 0;
  try {
    const run = await runnerOf({ childCheckpoints }).run(workflow, { input: "x" });
    await countPages();
    expect(run.status).toBe("succeeded");
    return { run, ...moved };
  } finally { for (const spy of spies) spy.mockRestore(); }
}

/**
 * What a run with one child of `steps` supersteps asks of a store, for each checkpoint of the child's history: how often the runner
 * hands it over, how often its id is read, and how many times its bytes are read or written, and copied. A checkpoint holds the state of every
 * step before it, so a longer history has larger checkpoints: the bytes are counted against the size of the history itself.
 */
async function costPerCheckpoint(store: ChildStore, steps: number): Promise<{ handedOver: number; idReads: number; bytes: number; copied: number }> {
  let handedOver = 0, idReads = 0, childRunId = "";
  const watched = (checkpoints: AgentWorkflowCheckpoint[]) => checkpoints.map((checkpoint) => {
    handedOver += 1;
    return Object.defineProperty({ ...checkpoint }, "id", { enumerable: true, get: () => { idReads += 1; return checkpoint.id; } });
  });
  const append = store.appendChildCheckpoints?.bind(store);
  const childCheckpoints = {
    recordChild: (entry: Entry) => { childRunId = entry.childRunId; return store.recordChild({ ...entry, checkpoints: watched(entry.checkpoints) }); },
    ...(append === undefined ? {} : { appendChildCheckpoints: ((entry, checkpoints) => append(entry, watched(checkpoints))) as typeof append }),
    linkCheckpoints: store.linkCheckpoints.bind(store),
    childCheckpoints: store.childCheckpoints.bind(store)
  };
  const { bytes, copied } = await counted(childCheckpoints, chain(steps));
  const work = { handedOver, idReads };
  expect(await store.size()).toBe(1);
  const history = await store.childCheckpoints(childRunId);
  expect(history.length).toBeGreaterThanOrEqual(steps);
  const size = Buffer.byteLength(JSON.stringify(history));
  return {
    handedOver: work.handedOver / history.length,
    idReads: work.idReads / history.length,
    bytes: bytes / size,
    copied: copied / size
  };
}

describe.each(STORES)("the cost of a child's history (%s)", (_name, make, passes) => {
  it("is no higher for each checkpoint of a history of 200 than of one of 50", async () => {
    const short = await costPerCheckpoint(make(), 50);
    const long = await costPerCheckpoint(make(), 200);
    // Once when it is taken, and once in the whole entry when the child returns.
    expect(long.handedOver, "times each checkpoint was handed to the store").toBeLessThanOrEqual(2);
    expect(long.idReads, "times each checkpoint's id was read").toBeLessThanOrEqual(short.idReads);
    expect(long.bytes, "times each byte of the history was read or written").toBeLessThanOrEqual(short.bytes * 1.05);
    expect(long.bytes, "times each byte of the history was read or written").toBeLessThanOrEqual(passes + 0.5);
    // A store that writes at all moves each byte at least once: the counters see it.
    expect(long.bytes).toBeGreaterThanOrEqual(Math.min(passes, 1));
    expect(long.copied, "times each byte of the history was copied").toBeLessThanOrEqual(short.copied * 1.05);
    // The runner makes text of about a quarter of the history whatever the store, and a store of each byte it writes, at most.
    expect(long.copied, "times each byte of the history was copied").toBeLessThanOrEqual(passes + 0.5);
  }, 60_000);

  it("is no higher for each of 200 steps after a finished child step than for each of 50", async () => {
    const costPerStep = async (steps: number) => {
      const store = make();
      const { run, bytes } = await counted(store, line("top", steps, line("small", 3)));
      const last = run.checkpoints.at(-1)!;
      expect(await store.childRunId(run.id, last.id, "kid")).toBeDefined();
      return bytes / steps;
    };
    // The pages SQLite writes for one link vary with the run's random ids, by a few percent; work that grew with the run was twice as much here.
    const short = await costPerStep(50);
    expect(await costPerStep(200), "bytes read or written for each step").toBeLessThanOrEqual(short * 1.5);
  }, 60_000);
});

class Failing extends exported.InMemoryWorkflowChildCheckpointStore {
  calls = 0;
  constructor(private readonly failures: number, private readonly code: string | undefined = "SQLITE_BUSY") { super(); }
  private maybeFail(): void {
    this.calls += 1;
    if (this.calls <= this.failures) throw Object.assign(new Error("database is locked"), this.code === undefined ? {} : { code: this.code });
  }
  override async recordChild(entry: Entry): Promise<void> { this.maybeFail(); return super.recordChild(entry); }
  override async linkCheckpoints(...args: Parameters<ChildStore["linkCheckpoints"]>): Promise<void> { this.maybeFail(); return super.linkCheckpoints(...args); }
}
const small = chain(3);

describe("a child store that is busy or broken", () => {
  it("is retried, and the run carries on and finishes", async () => {
    const store = new Failing(3);
    const run = await runnerOf({ childCheckpoints: store }).run(small, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(await store.size()).toBe(1);
  });

  it("does not fail the run when it keeps failing: the gap is logged and traced", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const trace = new InMemoryTraceSink();
      const store = new Failing(1_000_000, "SQLITE_IOERR");
      const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace }), childCheckpoints: store } as ConstructorParameters<typeof AgentWorkflowRunner>[0]).run(small, { input: "x" });
      expect(run.status).toBe("succeeded");
      expect(warn).toHaveBeenCalled();
      expect(trace.events.some((event) => event.kind === ("workflow.child_history.unrecorded" as never))).toBe(true);
      expect(String(warn.mock.calls[0]![0])).not.toContain("database is locked");
    } finally { warn.mockRestore(); }
  });
});

describe("several processes open one fresh SQLite file at once", () => {
  it("all succeed", async () => {
    const dist = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const script = path.join(scratch, "open.mjs");
    await writeFile(script, `
      import { DatabaseSync } from "node:sqlite";
      const { SqliteWorkflowChildCheckpointStore } = await import(process.argv[2]);
      const wait = Number(process.argv[4]) - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const db = new DatabaseSync(process.argv[3]);
      new SqliteWorkflowChildCheckpointStore(db);
      db.close();
    `);
    for (let round = 0; round < 3; round += 1) {
      const file = path.join(scratch, `fresh-${round}.sqlite`);
      const start = Date.now() + 1500;
      const codes = await Promise.all([0, 1, 2, 3].map(() => new Promise<{ code: number | null; err: string }>((resolve) => {
        const child = spawn(process.execPath, ["--no-warnings", script, dist, file, String(start)], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
        child.on("close", (code) => resolve({ code, err }));
      })));
      for (const { code, err } of codes) expect(code, err.split("\n")[0]).toBe(0);
    }
  }, 60_000);
});

describe.each(STORES)("an item index (%s)", (_name, make) => {
  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])("must be a whole number: %s is refused", async (bad) => {
    const store = make();
    await expect(store.linkCheckpoints("P", [{ checkpointId: "c", links: [{ nodeId: "kid", itemIndex: bad, childRunId: "x" }] }])).rejects.toThrow(/item index/i);
    await expect(store.recordChild({ childRunId: "x", workflowId: "w", parentRunId: "P", nodeId: "kid", itemIndex: bad, checkpoints: [] })).rejects.toThrow(/item index/i);
    expect(await store.childRunId("P", "c", "kid", bad)).toBeUndefined();
  });
});

describe("the file child checkpoint store's format", () => {
  it("is a new version, so an older build refuses the file instead of misreading it, and the earlier version still reads", async () => {
    const file = path.join(scratch, "versioned.json");
    const store = new exported.FileWorkflowChildCheckpointStore(file);
    await store.recordChild({ childRunId: "x", workflowId: "w", parentRunId: "P", nodeId: "kid", checkpoints: [] });
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(2);
    const earlier = path.join(scratch, "earlier-version.json");
    await writeFile(earlier, `${JSON.stringify({ version: 1, children: [{ childRunId: "y", workflowId: "w", parentRunId: "P", nodeId: "kid", checkpoints: [] }], links: [] })}\n`);
    expect(await new exported.FileWorkflowChildCheckpointStore(earlier).size()).toBe(1);
  });

  const waits: AgentWorkflow = {
    id: "waits", name: "Waits", entryNodeIds: ["in"], outputNodeId: "ok", edges: [{ id: "a", source: "in", target: "ok" }],
    nodes: [{ id: "in", kind: "input" }, { id: "ok", kind: "approval", config: { reason: "Approve." } }]
  };
  const secondChild = line("top", 0, line("small", 3));
  secondChild.nodes.splice(2, 0, { id: "next", kind: "workflow", config: { workflow: line("other", 5) as unknown as JsonObject, inputFrom: "input" } });
  secondChild.edges.splice(1, 1, { id: "second", source: "kid", target: "next" }, { id: "last", source: "next", target: "out" });
  it.each([
    ["ends", "succeeded", line("top", 5, line("small", 3))], ["pauses in its child", "waiting", line("top", 5, waits)],
    // While the second child runs, the parent links copies of its own checkpoint that it does not give again.
    ["ends after a second child", "succeeded", secondChild]
  ] as const)("leaves no journal and keeps no id once a run %s, so the file alone holds the run, as a build from before the links lines reads it", async (_when, status, workflow) => {
    const file = path.join(scratch, `left-${counter += 1}.json`);
    const store = new exported.FileWorkflowChildCheckpointStore(file);
    const run = await runnerOf({ childCheckpoints: store }).run(workflow, { input: "x" });
    expect(run.status).toBe(status);
    await expect(access(`${file}.journal`)).rejects.toThrow(/ENOENT/);
    const held = JSON.parse(await readFile(file, "utf8")) as { version: number; links: Array<[string, string]> };
    expect(held.version).toBe(2);
    expect((store as unknown as { linked: Map<string, unknown> }).linked.size).toBe(0);
    expect(held.links.some(([key]) => key.startsWith(`${run.id}\u0000${run.checkpoints.at(-1)!.id}\u0000kid\u0000`))).toBe(true);
  });
});

describe("the SQLite child store's indexes", () => {
  it("has one on the child run id of its links, for the delete that looks a child up", () => {
    const db = new DatabaseSync(":memory:");
    new exported.SqliteWorkflowChildCheckpointStore(db);
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'omega_child_checkpoint_links'").all() as Array<{ sql: string | null }>;
    expect(indexes.some((row) => /child_run_id/.test(row.sql ?? "") && !/PRIMARY/.test(row.sql ?? ""))).toBe(true);
  });
});

describe("a stateless child", () => {
  it("keeps the chain that lets its descendants be deleted with the run", async () => {
    const leaf: AgentWorkflow = { id: "leaf", name: "Leaf", entryNodeIds: ["in"], outputNodeId: "out", nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }], edges: [{ id: "a", source: "in", target: "out" }] };
    const middle: AgentWorkflow = { id: "middle", name: "Middle", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: leaf as unknown as JsonObject, inputFrom: "input" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }],
      edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }] };
    const top: AgentWorkflow = { id: "top", name: "Top", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: middle as unknown as JsonObject, inputFrom: "input", persistence: "stateless" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }],
      edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }] };
    for (const [, make] of STORES) {
      const store = make();
      const run = await runnerOf({ childCheckpoints: store }).run(top, { input: "x" });
      expect(run.status).toBe("succeeded");
      await store.deleteRun(run.id);
      expect(await store.size()).toBe(0);
    }
  });
});
