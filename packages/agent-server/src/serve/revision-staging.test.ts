// Passive candidate lifecycle, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) (read from process.env, as Studio reads it).
// With the flag on, a prepared candidate's ready() loads the project's code (its worker) and stops there: it performs no
// recovery, cron, notice or user mutation until an explicit activation commits admission and enables the rest. With the flag
// off, ready() stays read-only and activation keeps the legacy eager start. The store is read through independent read-only
// connections on the same SQLite file, so "nothing written" covers every table.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { StudioCronStore, StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import type { RevisionControlRuntime } from "./revision-control.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "revision-staging-fixture";
const DIGEST = `sha256:${"ab".repeat(32)}`;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** Every row of every table, through a read-only connection of its own. */
function snapshot(location: string): Record<string, unknown[]> {
  const db = new DatabaseSync(location, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((row) => String(row.name));
    return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]));
  } finally { db.close(); }
}
function read<T>(location: string, sql: string, ...params: string[]): T[] {
  const db = new DatabaseSync(location, { readOnly: true });
  try { return db.prepare(sql).all(...params) as T[]; } finally { db.close(); }
}
const until = async (check: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** A store a previous revision admitted (generation 1) and left: a due cron, a run its dead owner left running, an orphaned queued run. */
async function seeded(overlap: boolean, digest = DIGEST) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", overlap ? "1" : "0"); // unset is on now: the off arm names =0
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "revision-staging-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  const old = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old-process", incarnation: "old-boot" };
  store.revisionOwnership.register(old, 300_000);
  store.revisionOwnership.activate(old, 0, 1);
  const cron = new StudioCronStore(store.sqlite).create({ threadId: null, entryId: "greet", schedule: parseStudioCronSchedule("* * * * *", "UTC"),
    request: { input: { name: "cron" } }, createdBy: studioCronCreatedBy(`sha256:${"cd".repeat(32)}`) });
  const at = new Date().toISOString(), owner = { pid: 2_147_483_000, server: "gone-server", attempt: "gone-attempt" };
  const workflow = { id: "w", name: "W", nodes: [{ id: "input", kind: "input" as const }], edges: [] };
  const run = { id: "left-running", workflowId: "w", executionId: "left-running", traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    createdAt: at, startedAt: at, workflow, input: { input: "x" }, steps: [], checkpoints: [] };
  store.index.start(run, owner);
  store.index.queue({ ...run, id: "left-queued", executionId: "left-queued" });
  store.policies.set({ runId: "left-queued", createdAt: at, queuedBy: owner, afterSeconds: 3600 });
  store.close();
  const due = Date.parse(cron.nextRunAt!) + 1_000;
  const prepared = prepareAgentServerRevision({
    projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-staging-bearer", graceMs: 2_000,
    crons: { clock: () => due, tickMs: 20 },
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "2", OMEGA_DEPLOY_REVISION_DIGEST: digest }
  });
  cleanups.push(() => prepared.close());
  const workers = vi.spyOn(StudioWorkerHost, "start");
  return { location, prepared, workers, cron, before: snapshot(location) };
}
const status = (location: string, id: string) => read<{ status: string }>(location, "SELECT status FROM studio_runs WHERE id = ?", id)[0]?.status;
const firings = (location: string) => read<Record<string, unknown>>(location, "SELECT state, run_id, owner_runtime, reserved_run_id FROM studio_cron_firings");

describe("passive candidate lifecycle", () => {
  it("ready candidate performs no recovery, cron, notice or user mutation before activation", async () => {
    const f = await seeded(true);
    const ready = await f.prepared.ready() as { readonly codeReady?: boolean };
    // Code-ready: the project's worker is loaded, and nothing past it started.
    expect(ready.codeReady).toBe(true);
    expect(f.workers).toHaveBeenCalledTimes(1);
    expect((await f.workers.mock.results[0]!.value as StudioWorkerHost).info().state).toBe("ready");
    await new Promise((resolve) => setTimeout(resolve, 400)); // many cron ticks' worth
    expect(snapshot(f.location)).toEqual(f.before);
  }, 60_000);

  it("explicit admission enable starts recovery and crons only after admission commits, on the staged code", async () => {
    const f = await seeded(true);
    const ready = await f.prepared.ready() as { readonly runtime: RevisionControlRuntime };
    expect(status(f.location, "left-running")).toBe("running");
    const receipt = await f.prepared.activate({ operationId: "stage-cutover", runtime: ready.runtime, expectedAdmissionGeneration: 1 });
    expect(receipt.committedAdmissionGeneration).toBe(2);
    expect(f.workers).toHaveBeenCalledTimes(1); // the staged worker serves; activation loads no second copy
    expect(status(f.location, "left-running")).not.toBe("running");
    // The admitted runtime claims the firing for itself and it settles to the run it started.
    await until(() => firings(f.location).some((row) => row.state === "started"));
    const [firing] = firings(f.location);
    expect(firing).toMatchObject({ owner_runtime: JSON.stringify(ready.runtime), reserved_run_id: firing!.run_id });
    expect(read(f.location, "SELECT last_run_id FROM studio_crons WHERE id = ?", f.cron.id)).toEqual([{ last_run_id: firing!.run_id }]);
  }, 60_000);

  it("closing a staged candidate before activation stops its code and writes nothing", async () => {
    const f = await seeded(true);
    await f.prepared.ready();
    const worker = await f.workers.mock.results[0]!.value as StudioWorkerHost;
    const closed = vi.spyOn(worker, "close");
    await f.prepared.close();
    expect(closed).toHaveBeenCalled();
    expect(snapshot(f.location)).toEqual(f.before);
  }, 60_000);

  it("(control) flag off: ready loads no code and writes nothing; activation keeps the legacy eager start", async () => {
    const f = await seeded(false);
    const ready = await f.prepared.ready() as { readonly codeReady?: boolean; readonly runtime: RevisionControlRuntime };
    expect(ready.codeReady).toBeUndefined();
    expect(f.workers).not.toHaveBeenCalled();
    expect(snapshot(f.location)).toEqual(f.before);
    await f.prepared.activate({ operationId: "legacy-cutover", runtime: ready.runtime, expectedAdmissionGeneration: 1 });
    expect(f.workers).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("(control) flag off: OMEGA_DEPLOY_REVISION_DIGEST is not read, so a malformed value does not stop the start", async () => {
    const f = await seeded(false, "not-a-digest");
    const ready = await f.prepared.ready() as { readonly runtime: RevisionControlRuntime };
    await expect(f.prepared.activate({ operationId: "legacy-digest", runtime: ready.runtime, expectedAdmissionGeneration: 1 })).resolves.toMatchObject({ phase: "active" });
  }, 60_000);
});
