// omega serve reads a run count only for a managed deployment record, as it reads a runtime stop: a record without its own
// `managed` field has no managed boot to ask, so the count read is skipped and the answer carries no `runCount`. Through the real
// front server; the deploy code's gated reads (liveRunCount, liveRuntimeStop) and serve's container read (readLiveContainer) are
// stand-ins that count their calls, so no Docker is run and no token is sent.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { LocalDeploymentRecord, LocalRevision } from "../deploy/local-record.js";

const state = vi.hoisted(() => ({ counted: [] as string[], stopped: [] as string[], contained: [] as string[] }));
vi.mock("../deploy/local-runtime-runs.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../deploy/local-runtime-runs.js")>(),
  liveRunCount: async (_docker: unknown, _root: string, name: string) => { state.counted.push(name); return 6; }
}));
vi.mock("../deploy/local-docker-ops.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../deploy/local-docker-ops.js")>(),
  liveRuntimeStop: async (_docker: unknown, _root: string, name: string) => { state.stopped.push(name); return { readable: true, stop: undefined }; }
}));
vi.mock("./local-deployments-container.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./local-deployments-container.js")>(),
  readLiveContainer: async (_docker: unknown, record: LocalDeploymentRecord) => { state.contained.push(record.name); return "running"; }
}));

const { startAgentServer } = await import("./agent-server.js");
const { writeLocalRecord } = await import("../deploy/local-record.js");

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SERVE_TOKEN = "synthetic-run-count-managed-serve-token-00000";
let dir: string, serve: Awaited<ReturnType<typeof startAgentServer>>;

function record(name: string, managed: boolean): LocalDeploymentRecord {
  const revision = { revision: 1, image: `omega-deploy-${name}:r1`, container: `omega-deploy-${name}-r1`, createdAt: "2026-11-29T09:00:00.000Z", status: "live",
    bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) } as LocalRevision;
  const runtime = { deploymentId: name, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  return { schema: "omega-local-deployment/1", name, prefix: "omega-deploy", port: 18_793, volume: `omega-deploy-${name}-data`, studio: true, current: 1, revisions: [revision],
    ...(managed ? { managed: { containerId: "b".repeat(64), controlUrl: "http://127.0.0.1:8793",
      receipt: { runtime, phase: "active", operationId: "bootstrap-boot-one", committedAdmissionGeneration: 1 } } } : {}) } as LocalDeploymentRecord;
}

beforeAll(async () => {
  // The serve wiring imports these modules on each read; loading them once here keeps concurrent reads on the stand-ins.
  await Promise.all([import("../deploy/local-runtime-runs.js"), import("../deploy/local-docker-ops.js"), import("./local-deployments-container.js")]);
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-deployments-run-count-managed-"));
  const root = path.join(dir, "project");
  await cp(FIXTURE, root, { recursive: true });
  writeLocalRecord(root, record("boot", true), 0);
  writeLocalRecord(root, record("plain", false), 0);
  serve = await startAgentServer({ projectPath: root, port: 0, token: SERVE_TOKEN, storePath: path.join(dir, "serve.sqlite"), graceMs: 100,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "" } });
}, 120_000);

afterAll(async () => {
  await serve?.close();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

beforeEach(() => { state.counted.length = 0; state.stopped.length = 0; state.contained.length = 0; });

async function get(pathname: string): Promise<unknown> {
  const response = await fetch(`${serve.url}${pathname}`, { headers: { authorization: `Bearer ${SERVE_TOKEN}` } });
  expect(response.status, pathname).toBe(200);
  return await response.json();
}

it("RUNCOUNT-MANAGED-ONLY: an unmanaged live record gets no count read and no runCount; a managed one gets its count", { timeout: 60_000 }, async () => {
  const list = await get("/studio/v1/deployments") as Array<Record<string, unknown>>;
  expect(list.map((row) => [row.name, row.status, row.runCount])).toEqual([["boot", "live", 6], ["plain", "live", undefined]]);
  const plain = await get("/studio/v1/deployments/plain") as Record<string, unknown>;
  expect(plain).toMatchObject({ name: "plain", status: "live" });
  expect(Object.hasOwn(plain, "runCount")).toBe(false);
  expect(await get("/studio/v1/deployments/boot")).toMatchObject({ name: "boot", status: "live", runCount: 6 });
  expect(state.counted).toEqual(["boot", "boot"]);
  expect(state.stopped).toEqual(["boot", "boot"]);
  // The managed boot's stop read answered, so its container is not read; the unmanaged record's is, on the list and its detail.
  expect(state.contained).toEqual(["plain", "plain"]);
});
