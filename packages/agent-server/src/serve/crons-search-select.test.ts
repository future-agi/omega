// Cron search and count by assistant (LangGraph's assistant_id: an assistant id or the graph name, here the preset id or
// the entry id) and search's select (the fields a cron view shows, plus metadata and updatedAt on request).
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-search-select-token-000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function boot() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-search-select-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (route: string, body: unknown) => {
    const response = await fetch(server.url + route, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as any };
  };
  return call;
}

it("filters search and count by the assistant: the preset a cron was made from, or the entry it runs", async () => {
  const call = await boot();
  const make = async (extra: Record<string, unknown>) => (await call("/studio/v1/crons", { schedule: "0 3 * * *", entry: "greet", input: 1, ...extra })).body.id as string;
  const viaPreset = await make({ preset: { id: "asst-1" } });
  const other = await make({ preset: { id: "asst-2" } });
  const bare = await make({});
  const ids = async (filter: unknown) => (await call("/studio/v1/crons/search", filter)).body.crons.map((cron: { id: string }) => cron.id).sort();
  expect(await ids({ assistantId: "asst-1" })).toEqual([viaPreset]);
  expect(await ids({ assistantId: "asst-2" })).toEqual([other]);
  expect(await ids({ assistantId: "greet" })).toEqual([viaPreset, other, bare].sort());
  expect(await ids({ assistantId: "nobody" })).toEqual([]);
  expect((await call("/studio/v1/crons/count", { assistantId: "asst-1" })).body.count).toBe(1);
  expect((await call("/studio/v1/crons/count", { assistantId: "greet" })).body.count).toBe(3);
  for (const bad of ["", 3, null]) {
    const refused = await call("/studio/v1/crons/search", { assistantId: bad });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("assistantId");
  }
}, 60_000);

it("select limits each cron to the named fields (and id), and can add metadata and updatedAt; payload is refused", async () => {
  const call = await boot();
  const made = (await call("/studio/v1/crons", { schedule: "0 3 * * *", entry: "greet", input: { secret: "private-input" }, metadata: { team: "a" } })).body;
  const search = async (select: unknown) => call("/studio/v1/crons/search", { select });
  const slim = await search(["schedule", "metadata", "updatedAt"]);
  expect(slim.status).toBe(200);
  expect(slim.body.crons).toEqual([{ id: made.id, schedule: "0 3 * * *", metadata: { team: "a" }, updatedAt: expect.any(String) }]);
  expect((await search(["nextRunAt", "paused"])).body.crons[0]).toEqual({ id: made.id, nextRunAt: made.nextRunAt, paused: false });
  const plain = await call("/studio/v1/crons/search", {});
  expect(Object.hasOwn(plain.body.crons[0], "metadata")).toBe(false);
  expect(Object.hasOwn(plain.body.crons[0], "updatedAt")).toBe(false);
  const noMetadata = (await call("/studio/v1/crons", { schedule: "0 4 * * *", entry: "greet", input: 1 })).body;
  expect((await call("/studio/v1/crons/search", { select: ["metadata"], sortBy: "createdAt", sortOrder: "asc" })).body.crons
    .find((cron: { id: string }) => cron.id === noMetadata.id)).toEqual({ id: noMetadata.id, metadata: {} });
  for (const bad of [["payload"], ["input"], ["nope"], "schedule", [], ["schedule", "schedule"], [3]]) {
    const refused = await search(bad);
    expect(refused.status, JSON.stringify(bad)).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("select");
    expect(JSON.stringify(refused.body)).not.toContain("private-input");
  }
  expect((await call("/studio/v1/crons/count", { select: ["schedule"] })).status).toBe(400);
}, 60_000);
