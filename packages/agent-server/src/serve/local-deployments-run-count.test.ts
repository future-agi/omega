// walk-lead's Agents QC, step 12: "the run made against the local deployment (`omega runs create … --server <deployment url>`)
// shows only in the deployment's own Studio, not in serve's Studio for the same project". GET /studio/v1/deployments and
// /deployments/{name} on omega serve carry `runCount`, how many runs a live deployment's running server lists, so serve's Studio
// links to that deployment's own Runs page with its count. The count is read with the deployment token as a bearer header sent
// only to the revision's loopback port; the answer carries the number alone. The running deployment is a real omega serve (the
// fixture project, real SQLite store) given two runs over HTTP; the Docker gate in front of the read (liveRunCount: the boot
// proven, its port bound on loopback) is left out here, as in local-deployments-runtime-stop.test.ts: no Docker is run.
import { writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tokenFileOf, writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { createLocalDeploymentsMount } from "./local-deployments.js";
import type { ServeMountContext } from "./mounts/types.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const TOKEN = "synthetic-local-deployments-run-count-token-00000";
let dir: string, root: string, live: AgentServerHandle;

function revision(n: number, createdAt: string, status: LocalRevision["status"] = "live"): LocalRevision {
  return { revision: n, image: `omega-deploy-walk:r${n}`, container: `omega-deploy-walk-r${n}`, createdAt, status, bundleSha256: String(n).repeat(64),
    contentSha256: "c".repeat(64) } as LocalRevision;
}

async function total(): Promise<number> {
  const response = await fetch(`${live.url}/studio/v1/runs?limit=1`, { headers: { authorization: `Bearer ${TOKEN}` } });
  return (await response.json() as { total: number }).total;
}

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-deployments-run-count-"));
  root = path.join(dir, "project");
  await cp(FIXTURE, root, { recursive: true });
  live = await startAgentServer({ projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "live.sqlite"), graceMs: 100,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "" } });
  for (const name of ["Ada", "Grace"]) {
    const started = await fetch(`${live.url}/studio/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "greet", input: { name } }) });
    expect(started.status).toBeLessThan(300);
  }
  for (let tries = 0; tries < 200 && await total() < 2; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  const port = Number(new URL(live.url).port);
  // walk: one live revision on the running server's port. gone: its only revision failed, so nothing serves it.
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "walk", prefix: "omega-deploy", port, volume: "omega-deploy-walk-data",
    studio: true, current: 1, revisions: [revision(1, "2026-11-29T09:00:00.000Z")] } as LocalDeploymentRecord, 0);
  writeFileSync(tokenFileOf(root, "walk"), `${TOKEN}\n`, { mode: 0o600 });
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "gone", prefix: "omega-deploy", port, volume: "omega-deploy-gone-data",
    studio: true, current: null, revisions: [revision(1, "2026-11-29T08:00:00.000Z", "failed")] } as LocalDeploymentRecord, 0);
  writeFileSync(tokenFileOf(root, "gone"), `${TOKEN}\n`, { mode: 0o600 });
}, 120_000);

afterAll(async () => {
  await live?.close();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

type Options = Parameters<typeof createLocalDeploymentsMount>[0] & {
  readonly runtimeRuns?: (name: string, record: LocalDeploymentRecord) => Promise<number | undefined>;
};
/** The deploy code's own count read (the module the fix adds), against the record's port. */
const countRead = async (name: string, record: LocalDeploymentRecord): Promise<number | undefined> =>
  (await import("../deploy/local-runtime-runs.js")).readRuntimeRunCount(root, name, record.port);

/** Answers one GET through the mount itself, as the front server hands it a request it admitted. */
async function get(pathname: string, runtimeRuns: Options["runtimeRuns"]) {
  const options: Options = { projectRoot: root, project: () => "fixture", runtimeRuns };
  const mount = createLocalDeploymentsMount(options);
  let answer: { status: number; body: unknown } | undefined;
  const context = {
    method: "GET", pathname, search: "", studioPage: false, cors: {}, tokenAccepted: true,
    sendJson: (status: number, body: unknown) => { answer = { status, body }; },
    sendError: (status: number, code: string) => { answer = { status, body: { error: { code } } }; }
  } as unknown as ServeMountContext;
  await mount.handle(context);
  expect(answer).toBeDefined();
  return answer!;
}

describe("Agents step 12: a live local deployment's run count on omega serve", { timeout: 60_000 }, () => {
  it("lists runCount as the live deployment's running server counts its runs, with no token in the answer", async () => {
    expect(await total()).toBe(2);
    const list = await get("/studio/v1/deployments", countRead);
    expect(list.status).toBe(200);
    const items = list.body as Record<string, unknown>[];
    expect(items.find((item) => item.name === "walk")).toMatchObject({ name: "walk", status: "live", runCount: 2 });
    expect(JSON.stringify(list.body)).not.toContain(TOKEN);
    const detail = await get("/studio/v1/deployments/walk", countRead);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ name: "walk", status: "live", runCount: 2 });
    expect(JSON.stringify(detail.body)).not.toContain(TOKEN);
  });

  it("reads no count for a deployment that does not read live, and leaves runCount out of its item", async () => {
    const asked: string[] = [];
    const list = await get("/studio/v1/deployments", async (name, record) => { asked.push(name); return await countRead(name, record); });
    const gone = (list.body as Record<string, unknown>[]).find((item) => item.name === "gone");
    expect(gone).toMatchObject({ name: "gone", status: "failed" });
    expect(Object.hasOwn(gone!, "runCount")).toBe(false);
    expect(asked).toEqual(["walk"]);
  });

  it("fails closed: a wrong token, a token file that is missing or a port that is not a port reads no count", async () => {
    const { readRuntimeRunCount } = await import("../deploy/local-runtime-runs.js");
    const port = Number(new URL(live.url).port);
    expect(await readRuntimeRunCount(root, "walk", port)).toBe(2);
    writeFileSync(tokenFileOf(root, "gone"), "synthetic-wrong-token-for-run-count-tests-0000\n", { mode: 0o600 });
    expect(await readRuntimeRunCount(root, "gone", port)).toBeUndefined();
    expect(await readRuntimeRunCount(root, "absent", port)).toBeUndefined();
    let fetched = false;
    expect(await readRuntimeRunCount(root, "walk", 0, async () => { fetched = true; return new Response("{}"); })).toBeUndefined();
    expect(fetched).toBe(false);
    // An answer that is not a run list page (no whole-number total) is no count either.
    expect(await readRuntimeRunCount(root, "walk", port, async () => new Response(JSON.stringify({ total: "2" })))).toBeUndefined();
    // When a count is read, the token goes only as a bearer header to the revision's loopback port.
    const seen: Array<{ url: string; authorization: string | null }> = [];
    await readRuntimeRunCount(root, "walk", port, async (url, init) => {
      seen.push({ url, authorization: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify({ runs: [], total: 5, nextOffset: null }));
    });
    expect(seen).toEqual([{ url: `http://127.0.0.1:${port}/studio/v1/runs?limit=1`, authorization: `Bearer ${TOKEN}` }]);
  });
});
