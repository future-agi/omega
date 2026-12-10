// Production readiness must distinguish a live worker from a project that can actually run an entry.
// Real worker + front server, dependency-free module fixtures, no Docker or external services.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { waitForHealth } from "../deploy/health-wait.js";
import { startAgentServer, withoutServerToken, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const handles: AgentServerHandle[] = [];
const dirs: string[] = [];
const deployment = { name: "entry-readiness", revision: 2 };
const entryDiagnostics = [{ id: "broken", code: "export_not_found" }];

afterEach(async () => {
  try {
    await Promise.all(handles.splice(0).map((handle) => handle.close()));
  } finally {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

async function serve(includeRunnableEntry: boolean, extraEnv: NodeJS.ProcessEnv = {}) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-entry-readiness-")));
  dirs.push(dir);
  const projectPath = path.join(dir, "project");
  await mkdir(projectPath);
  // A valid bare graph is runnable without an app or a provider. The declared missing export is the
  // only difference between the broken entry and the good one: the module itself exists and loads.
  await writeFile(path.join(projectPath, "entry.mjs"), `export const workflow = {
    id: "echo", name: "Echo",
    nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
    edges: [{ id: "e", source: "input", target: "final" }]
  };\n`);
  const entries = [{ id: "broken", kind: "workflow", module: "./entry.mjs", export: "missing" }];
  if (includeRunnableEntry) entries.push({ id: "good", kind: "workflow", module: "./entry.mjs", export: "workflow" });
  await writeFile(path.join(projectPath, "omega.studio.json"), JSON.stringify({ name: "entry-readiness", entries }));
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath, host: "127.0.0.1", port: 0, token, storePath: path.join(dir, "runs.sqlite"),
    env: { ...withoutServerToken(process.env), OMEGA_DEPLOY_NAME: deployment.name, OMEGA_DEPLOY_REVISION: String(deployment.revision), ...extraEnv }
  });
  handles.push(handle);
  return { handle, client: new StudioClient({ baseUrl: handle.url, token }) };
}

describe("omega serve entry readiness", { timeout: 60_000 }, () => {
  it("refuses readiness when the only entry has a missing export, even though its worker is ready", async () => {
    const { handle } = await serve(false);
    expect(handle.worker.info().state).toBe("ready");
    expect(handle.project.entries).toHaveLength(1);
    expect(handle.project.entries[0]?.loadError?.code).toBe("export_not_found");
    expect(handle.project.entries[0]?.body?.fixture).toBeUndefined();

    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ status: "unavailable", worker: "ready", deployment, entryDiagnostics, stopped: null });
    expect((await fetch(`${handle.url}/health`, { method: "HEAD" })).status).toBe(503);
    // This is the same polling function used inside local Docker's rollback-protected health phase.
    await expect(waitForHealth(handle.url, { revision: deployment.revision, timeoutMs: 0, intervalMs: 1 }))
      .rejects.toMatchObject({ name: "HealthWaitError", last: expect.stringContaining("export_not_found") });
  });

  it("keeps a partially loaded project ready, reports the bad entry and runs the good entry", async () => {
    const { handle, client } = await serve(true);
    expect(handle.project.entries.find((entry) => entry.id === "good")?.body?.fixture).toBeDefined();
    expect(handle.project.entries.find((entry) => entry.id === "broken")?.loadError?.code).toBe("export_not_found");

    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", worker: "ready", deployment, entryDiagnostics, stopped: null });
    await expect(waitForHealth(handle.url, { revision: deployment.revision, timeoutMs: 0, intervalMs: 1 }))
      .resolves.toMatchObject({ status: "ok", deployment, entryDiagnostics });
    const run = await client.run({ entry: "good", input: "still runnable" });
    expect(run.status).toBe("succeeded");

    await handle.drain();
    const draining = await fetch(`${handle.url}/health`);
    expect(draining.status).toBe(503);
    expect(await draining.json()).toMatchObject({ status: "draining", entryDiagnostics });
  });
});

// A run events address and a key id but no secret file, as after a restart inside the container: the server holds its
// notices (run-events/config.ts, `no_secret`), so it sends nothing and no events route is needed.
const heldRunEvents = {
  OMEGA_RUN_EVENTS_URL: "http://127.0.0.1:9/deploy-telemetry/v1/dep-entry-readiness/run-events",
  OMEGA_RUN_EVENTS_KEY_ID: "test-run-events-key-id"
};

describe("omega serve entry readiness with run events", { timeout: 60_000 }, () => {
  it("reports the run events state next to the entry diagnostics, ready and draining", async () => {
    const { handle } = await serve(true, heldRunEvents);
    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", worker: "ready", deployment, entryDiagnostics, run_events: "no_secret", stopped: null });

    await handle.drain();
    const draining = await fetch(`${handle.url}/health`);
    expect(draining.status).toBe(503);
    expect(await draining.json()).toMatchObject({ status: "draining", deployment, entryDiagnostics, run_events: "no_secret" });
  });

  it("keeps a project with no runnable entry unavailable, and still says why run events are held", async () => {
    const { handle } = await serve(false, heldRunEvents);
    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ status: "unavailable", worker: "ready", deployment, entryDiagnostics, run_events: "no_secret", stopped: null });
  });
});
