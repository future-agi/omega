// A managed server's drain waits on the durable drain predicate of the shared file, not only on
// HTTP and worker idleness, and declares its sidecars so a cutover can refuse overlap. Flag OFF keeps today's drain.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { startAgentServer } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const AT = "2026-11-19T00:00:00.000Z";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});
async function boot() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "revision-drain-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "studio.sqlite");
  const handle = await startAgentServer({
    projectPath: FIXTURE, storePath: file, host: "127.0.0.1", port: 0, token: mintServeToken(), graceMs: 300,
    env: { OMEGA_DEPLOY_NAME: "drain-fixture", OMEGA_DEPLOY_REVISION: "1" }, managedRuntime: { expectedAdmissionGeneration: 0, leaseMs: 5_000 }
  });
  cleanups.push(() => handle.close());
  const observer = await StudioDevStore.open({ location: file });
  cleanups.push(() => observer.close());
  const identity = String(observer.sqlite.prepare("SELECT identity FROM studio_admission WHERE deployment_id = 'drain-fixture'").get()?.identity);
  return { handle, observer, identity };
}
function resumable(store: StudioDevStore, id: string, owner: string) {
  store.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, interrupted_at,
    workflow_json, input_json, steps_json, checkpoints_json, owner_runtime) VALUES (?, 'flow', 'interrupted', 1, 'trace', ?, ?, ?, ?, '{}', '{}', '[]', '[]', ?)`)
    .run(id, AT, AT, AT, AT, owner);
}

describe("managed drain under revision overlap", () => {
  it("HTTP idle is not drain complete while a detached or resumable run remains", async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const { handle, observer, identity } = await boot();
    resumable(observer, "run-resumable", identity);
    // No request is open and the worker is idle: the durable rows still name a run this runtime owes.
    const report = await handle.drain();
    expect(report.unfinished).toBeGreaterThan(0);
    expect(report.revision).toMatchObject({ complete: false, resumable: ["run-resumable"] });
    expect(report.waitedMs).toBeGreaterThanOrEqual(250);
  });

  it("declares every sidecar kind the server reaches, so overlap is refused before any withdrawal", async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const { observer, identity } = await boot();
    expect(observer.sqlite.prepare("SELECT sidecars FROM studio_revision_sidecars WHERE identity = ?").get(identity)?.sidecars)
      .toBe(JSON.stringify(["control", "file", "mcp", "trace"]));
  });

  it("on by default; =0 keeps today's drain: no durable predicate, no declaration", async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    const { handle, observer, identity } = await boot();
    resumable(observer, "run-resumable", identity);
    const report = await handle.drain();
    expect(report).toMatchObject({ unfinished: 0, queued: 0 });
    expect(Object.hasOwn(report, "revision")).toBe(false);
    expect(observer.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_sidecars").get()?.n).toBe(0);
  });
});
