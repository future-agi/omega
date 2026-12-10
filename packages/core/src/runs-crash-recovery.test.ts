// Durable runs across process crashes: a worker that dies between claiming a run and settling it, a
// second worker that recovers it, two workers that recover at once, a store file that moves, and a store
// lock or temp file a dead process left behind. Real child processes and real stores; the model is the
// echo provider, so the only thing under test is the run lifecycle.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  DurableRunClaimError,
  DurableRunController,
  DurableRunWorker,
  EchoModelProvider,
  FileDurableRunStore,
  InMemoryDurableRunStore,
  OmegaRuntime,
  ProviderRegistry,
  SqliteDurableRunStore,
  type AgentSpec,
  type DurableRunStore,
  type RunOutput
} from "./index.js";
import { readStoreJsonSync, writeStoreFileSync } from "../../../scripts/lib/store-text.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = pathToFileURL(join(HERE, "index.ts")).href;
const agent: AgentSpec = { id: "crash-agent", name: "Crash Agent", instructions: "Do the work.", model: "echo" };
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-runs-crash-"));
  dirs.push(dir);
  return dir;
}

function echoRuntime(onRun?: () => void): OmegaRuntime {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  if (onRun === undefined) return runtime;
  const run = runtime.run.bind(runtime);
  runtime.run = (async (...args: Parameters<OmegaRuntime["run"]>): Promise<RunOutput> => { onRun(); return run(...args); }) as OmegaRuntime["run"];
  return runtime;
}

/** Run a module-level script in a fresh node process; resolves with its exit code, signal and output. */
function child(source: string, env: Record<string, string>): Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }> {
  return new Promise((done) => {
    const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
      cwd: resolve(HERE, ".."),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => { out += String(chunk); });
    proc.stderr.on("data", (chunk) => { err += String(chunk); });
    proc.on("close", (code, signal) => done({ code, signal, out, err }));
  });
}

const OPEN = `
const m = await import(${JSON.stringify(INDEX)});
const open = async () => process.env.RUN_BACKEND === "sqlite"
  ? await m.SqliteDurableRunStore.open(process.env.RUN_STORE)
  : new m.FileDurableRunStore(process.env.RUN_STORE);
const echo = () => new m.OmegaRuntime({ providers: new m.ProviderRegistry().register(new m.EchoModelProvider()) });
`;

/** Claims the run, then dies by SIGKILL before it settles anything: no finally, no lease release. */
const CLAIM_AND_DIE = `${OPEN}
const controller = new m.DurableRunController({ runtime: echo(), store: await open() });
const claimed = await controller.claim(process.env.RUN_ID, { workerId: "doomed" });
process.stdout.write("CLAIMED " + claimed.status + "\\n");
process.kill(process.pid, "SIGKILL");
`;

const CLAIM_ONCE = `${OPEN}
const controller = new m.DurableRunController({ runtime: echo(), store: await open() });
const parent = process.ppid, until = Date.now() + 60000;
while (!(await import("node:fs")).existsSync(process.env.RUN_GATE)) { if (process.ppid !== parent || Date.now() > until) process.exit(4); await new Promise((r) => setTimeout(r, 2)); }
try { await controller.claim(process.env.RUN_ID, { workerId: process.env.RUN_WORKER }); process.stdout.write("WON\\n"); }
catch (error) { process.stdout.write(error instanceof m.DurableRunClaimError ? "LOST " + error.status + "\\n" : "ERROR " + error + "\\n"); }
`;

const DRAIN = `${OPEN}
let ran = 0;
const runtime = echo();
const run = runtime.run.bind(runtime);
runtime.run = async (...args) => { ran += 1; return run(...args); };
const worker = new m.DurableRunWorker({ controller: new m.DurableRunController({ runtime, store: await open() }), workerId: process.env.RUN_WORKER });
const parent = process.ppid, until = Date.now() + 60000;
while (!(await import("node:fs")).existsSync(process.env.RUN_GATE)) { if (process.ppid !== parent || Date.now() > until) process.exit(4); await new Promise((r) => setTimeout(r, 2)); }
const result = await worker.run();
process.stdout.write("DONE " + JSON.stringify(result.runs.map((r) => r.id)) + "\\n");
`;

type Backend = "file" | "sqlite";
async function openStore(backend: Backend, dir: string): Promise<{ store: DurableRunStore & { close?(): void }; env: Record<string, string> }> {
  const path = join(dir, backend === "file" ? "runs.json" : "runs.sqlite");
  const store = backend === "file" ? new FileDurableRunStore(path) : await SqliteDurableRunStore.open(path);
  return { store, env: { RUN_STORE: path, RUN_BACKEND: backend } };
}

for (const backend of ["file", "sqlite"] as const) {
  describe(`a worker that dies between claim and settle (${backend} store)`, () => {
    it("leaves the run running, and a second worker recovers it once it is stale and finishes it exactly once", async () => {
      const dir = tmp();
      const { store, env } = await openStore(backend, dir);
      const submitter = new DurableRunController({ runtime: echoRuntime(), store });
      const queued = await submitter.submit(agent, { input: "survive the crash" });

      const dead = await child(CLAIM_AND_DIE, { ...env, RUN_ID: queued.id });
      expect(dead.out).toContain("CLAIMED running");
      expect(dead.signal).toBe("SIGKILL");
      const orphan = await store.get(queued.id);
      expect(orphan?.status).toBe("running");
      expect(orphan?.metadata?.assignedWorkerId).toBe("doomed");

      // A fresh claim is not stale: the recovering worker must leave it alone until recoverStaleAfterMs passes.
      let runs = 0;
      const notYet = new DurableRunWorker({ controller: new DurableRunController({ runtime: echoRuntime(() => { runs += 1; }), store }), workerId: "early", recoverStaleAfterMs: 3_600_000 });
      expect(await notYet.runOnce()).toBeUndefined();
      expect(runs).toBe(0);
      expect((await store.get(queued.id))?.status).toBe("running");

      await new Promise((r) => setTimeout(r, 20));
      const rescuer = new DurableRunWorker({ controller: new DurableRunController({ runtime: echoRuntime(() => { runs += 1; }), store }), workerId: "rescuer", recoverStaleAfterMs: 10 });
      const done = await rescuer.runOnce();
      expect(runs).toBe(1);
      expect(done?.id).toBe(queued.id);
      expect(done?.status).toBe("succeeded");
      expect(done?.output?.content).toBe("Echo: survive the crash");
      expect(done?.metadata?.assignedWorkerId).toBe("rescuer");
      expect(done?.metadata?.recoveredByWorkerId).toBe("rescuer");
      expect(done?.checkpoints.filter((c) => c.reason === "Recovered stale running job for redispatch.")).toHaveLength(1);
      // Nothing is left to run: the finished run is not recovered or run again.
      expect(await rescuer.runOnce()).toBeUndefined();
      expect(runs).toBe(1);
    }, 60_000);

    it("lets exactly one of several processes claim a queued run; the others see a claim conflict", async () => {
      const dir = tmp();
      const { store, env } = await openStore(backend, dir);
      const queued = await new DurableRunController({ runtime: echoRuntime(), store }).submit(agent, { input: "one winner" });
      const gate = join(dir, "go");
      const racers = Array.from({ length: 5 }, (_, i) => child(CLAIM_ONCE, { ...env, RUN_ID: queued.id, RUN_GATE: gate, RUN_WORKER: `racer-${i}` }));
      await new Promise((r) => setTimeout(r, 1500));
      writeFileSync(gate, "go");
      const results = await Promise.all(racers);
      const verdicts = results.map((r) => r.out.trim());
      expect(verdicts.filter((v) => v === "WON"), JSON.stringify(results.map((r) => r.err))).toHaveLength(1);
      expect(verdicts.filter((v) => v === "LOST running")).toHaveLength(4);
      const stored = await store.get(queued.id);
      expect(stored?.status).toBe("running");
      expect(String(stored?.metadata?.assignedWorkerId)).toMatch(/^racer-\d$/);
    }, 90_000);

    it("three worker processes drain twelve queued runs: each runs once, none twice, none lost", async () => {
      const dir = tmp();
      const { store, env } = await openStore(backend, dir);
      const submitter = new DurableRunController({ runtime: echoRuntime(), store });
      const ids = new Set<string>();
      for (let i = 0; i < 12; i += 1) ids.add((await submitter.submit(agent, { input: `job ${i}` })).id);
      const gate = join(dir, "go");
      const workers = Array.from({ length: 3 }, (_, i) => child(DRAIN, { ...env, RUN_GATE: gate, RUN_WORKER: `w${i}` }));
      await new Promise((r) => setTimeout(r, 1500));
      writeFileSync(gate, "go");
      const results = await Promise.all(workers);
      const handled = results.flatMap((r) => JSON.parse(/DONE (.*)/.exec(r.out)?.[1] ?? "null") as string[]);
      expect(handled.sort(), JSON.stringify(results.map((r) => r.err))).toEqual([...ids].sort());
      const all = await store.list();
      expect(all.map((r) => r.status)).toEqual(Array.from({ length: 12 }, () => "succeeded"));
      expect(all.every((r) => r.output?.content === `Echo: ${(r.input as { input: string }).input}`)).toBe(true);
    }, 120_000);

    it("three worker handles in one process recovering the same orphan at the same moment run it once", async () => {
      const dir = tmp();
      const { store } = await openStore(backend, dir);
      const queued = await new DurableRunController({ runtime: echoRuntime(), store }).submit(agent, { input: "recover once" });
      await store.update(queued.id, { status: "running", startedAt: "2000-01-01T00:00:00.000Z" });
      await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.
      let runs = 0;
      const make = (id: string) => new DurableRunWorker({ controller: new DurableRunController({ runtime: echoRuntime(() => { runs += 1; }), store }), workerId: id, recoverStaleAfterMs: 1 });
      const finished = await Promise.all([make("a").runOnce(), make("b").runOnce(), make("c").runOnce()]);
      expect(runs).toBe(1);
      expect(finished.filter((r) => r !== undefined)).toHaveLength(1);
      const stored = await store.get(queued.id);
      expect(stored?.status).toBe("succeeded");
      expect(stored?.checkpoints.filter((c) => c.reason === "Recovered stale running job for redispatch.")).toHaveLength(1);
    }, 60_000);
  });
}

describe("stale recovery is a compare-and-set on the claim", () => {
  const stores: Array<[string, () => Promise<DurableRunStore & { close?(): void }>]> = [
    ["memory", async () => new InMemoryDurableRunStore()],
    ["file", async () => new FileDurableRunStore(join(tmp(), "runs.json"))],
    ["sqlite", async () => SqliteDurableRunStore.open(join(tmp(), "runs.sqlite"))]
  ];
  for (const [name, open] of stores) {
    it(`${name}: recovers the claim it was told about, and refuses once the run was claimed again`, async () => {
      const store = await open();
      const recover = (store as unknown as { recoverStale: (id: string, startedAt: string | undefined, checkpoint: object, patch: object) => Promise<{ status: string } | undefined> }).recoverStale.bind(store);
      const run = await store.create({ agent, input: { input: "x" }, status: "queued" });
      const first = await store.claim(run.id, { status: "running", startedAt: "2020-01-01T00:00:00.000Z", metadata: { assignedWorkerId: "w1" } });
      expect(first.claimed.startedAt).toBe("2020-01-01T00:00:00.000Z");
      // Another worker recovers it (S1) and claims it again (S2).
      const patch = { status: "queued", metadata: { recoveredAt: "now" } };
      const checkpoint = { status: "queued", reason: "Recovered stale running job for redispatch." };
      expect((await recover(run.id, "2020-01-01T00:00:00.000Z", checkpoint, patch))?.status).toBe("queued");
      await store.claim(run.id, { status: "running", startedAt: "2021-01-01T00:00:00.000Z", metadata: { assignedWorkerId: "w2" } });
      // A slow third worker still holds the S1 listing: it must not requeue the run w2 is running.
      expect(await recover(run.id, "2020-01-01T00:00:00.000Z", checkpoint, patch)).toBeUndefined();
      const stored = await store.get(run.id);
      expect(stored?.status).toBe("running");
      expect(stored?.metadata?.assignedWorkerId).toBe("w2");
      expect(stored?.checkpoints.filter((c) => c.reason === checkpoint.reason)).toHaveLength(1);
      // And a run that is not running at all is never recovered.
      await store.update(run.id, { status: "succeeded" });
      expect(await recover(run.id, "2021-01-01T00:00:00.000Z", checkpoint, patch)).toBeUndefined();
      store.close?.();
    });
  }
});

describe("a late result from a worker that was recovered from", () => {
  it("cannot overwrite the run its replacement finished", async () => {
    const dir = tmp();
    const store = new FileDurableRunStore(join(dir, "runs.json"));
    const original = new DurableRunController({ runtime: echoRuntime(), store });
    const queued = await original.submit(agent, { input: "who finishes" });
    const claimed = await original.claim(queued.id, { workerId: "slow" });
    await store.update(queued.id, { startedAt: "2000-01-01T00:00:00.000Z" });
    await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.
    const replacement = new DurableRunWorker({ controller: new DurableRunController({ runtime: echoRuntime(), store }), workerId: "fast", recoverStaleAfterMs: 1 });
    const finished = await replacement.runOnce();
    expect(finished?.status).toBe("succeeded");
    const late: RunOutput = { ...finished!.output!, content: "LATE RESULT" };
    await expect(original.complete(claimed.id, late)).rejects.toThrow(/succeeded and cannot be completed/);
    expect((await original.fail(claimed.id, "late failure")).status).toBe("succeeded");
    expect((await store.get(queued.id))?.output?.content).toBe("Echo: who finishes");
  });
});

describe("the file store after a crash or a move", () => {
  it("is not blocked by a lock a dead process left behind, and does not wait out the 30 s stale timer", async () => {
    const dir = tmp();
    const path = join(dir, "runs.json");
    const dead = await child("process.stdout.write(String(process.pid))", {});
    const lock = `${path}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: Number(dead.out), createdAt: new Date().toISOString(), storePath: path }));
    const started = Date.now();
    const record = await new FileDurableRunStore(path).create({ agent, input: { input: "after the crash" }, status: "queued" });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(record.status).toBe("queued");
    expect(existsSync(lock)).toBe(false);
  });

  it("ignores a temp file a crashed writer left next to the store", async () => {
    const dir = tmp();
    const path = join(dir, "runs.json");
    const store = new FileDurableRunStore(path);
    const kept = await store.create({ agent, input: { input: "kept" }, status: "queued" });
    writeFileSync(`${path}.424242.tmp`, "[{\"half\": a write");
    expect((await new FileDurableRunStore(path).list()).map((r) => r.id)).toEqual([kept.id]);
    const next = await new FileDurableRunStore(path).create({ agent, input: { input: "next" }, status: "queued" });
    expect((await store.list()).map((r) => r.id).sort()).toEqual([kept.id, next.id].sort());
  });

  it("refuses a corrupt store file instead of treating it as empty and overwriting it", async () => {
    const dir = tmp();
    const path = join(dir, "runs.json");
    writeFileSync(path, "[{\"id\": \"cut off here");
    const store = new FileDurableRunStore(path);
    await expect(store.list()).rejects.toThrow();
    await expect(store.create({ agent, input: { input: "x" }, status: "queued" })).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe("[{\"id\": \"cut off here");
  });

  it("keeps an entry it cannot read when it rewrites the file, instead of deleting it", async () => {
    const dir = tmp();
    const path = join(dir, "runs.json");
    const store = new FileDurableRunStore(path);
    const run = await store.create({ agent, input: { input: "mine" }, status: "queued" });
    const stranger = { id: "from-a-newer-omega", schemaVersion: 99, payload: { keep: "me" } };
    writeStoreFileSync(path, JSON.stringify([...(readStoreJsonSync(path) as unknown[]), stranger]));
    expect((await store.list()).map((r) => r.id)).toEqual([run.id]);
    await store.update(run.id, { status: "running" });
    const onDisk = readStoreJsonSync(path) as Array<{ id: string }>;
    expect(onDisk.map((entry) => entry.id).sort()).toEqual([run.id, "from-a-newer-omega"].sort());
    expect(onDisk.find((entry) => entry.id === "from-a-newer-omega")).toEqual(stranger);
  });

  it("resumes a paused run from the same records after the store file is renamed and moved to a new directory", async () => {
    const dir = tmp();
    const before = join(dir, "old", "runs.json");
    const first = new DurableRunController({ runtime: echoRuntime(), store: new FileDurableRunStore(before) });
    const paused = await first.submit(agent, { input: "original input" }, { paused: true, reason: "wait for the move" });
    expect(paused.status).toBe("paused");
    mkdirSync(join(dir, "new", "archive"), { recursive: true });
    const after = join(dir, "new", "archive", "renamed-runs.json");
    renameSync(before, after);

    const moved = new FileDurableRunStore(after);
    const second = new DurableRunController({ runtime: echoRuntime(), store: moved });
    expect((await moved.get(paused.id))?.status).toBe("paused");
    expect(await new FileDurableRunStore(before).list()).toEqual([]); // the old path is simply empty now
    const resumed = await second.resume(paused.id, { input: { input: "edited after the move" } });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output?.content).toBe("Echo: edited after the move");
    expect(resumed.checkpoints.map((c) => c.status)).toEqual(expect.arrayContaining(["paused", "queued"]));
  });

  it("claims an already-claimed run for no one, whichever store handle asks", async () => {
    const dir = tmp();
    const path = join(dir, "runs.json");
    const a = new DurableRunController({ runtime: echoRuntime(), store: new FileDurableRunStore(path) });
    const b = new DurableRunController({ runtime: echoRuntime(), store: new FileDurableRunStore(path) });
    const queued = await a.submit(agent, { input: "claimed" });
    await a.claim(queued.id);
    await expect(b.claim(queued.id)).rejects.toBeInstanceOf(DurableRunClaimError);
  });
});
