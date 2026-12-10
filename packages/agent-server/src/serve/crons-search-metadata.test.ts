// Cron search and count filter by exact metadata (LangGraph's crons.search(metadata=...)): every key and value given must
// equal the cron's saved run metadata. A cron with no metadata matches no metadata filter; a bad filter is a 400 naming the field.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-search-metadata-token-0000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("filters search and count by exact metadata and refuses a malformed filter", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-search-metadata-"));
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
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const create = async (metadata?: Record<string, unknown>) => {
    const response = await call("/studio/v1/crons", { schedule: "0 3 * * *", entry: "greet", input: { name: "fixture" }, ...(metadata === undefined ? {} : { metadata }) });
    expect(response.status).toBe(201);
    return response.body.id as string;
  };
  const a = await create({ team: "a" });
  const b = await create({ team: "b", tier: 1 });
  const none = await create();
  const ids = async (filter: unknown) => {
    const found = await call("/studio/v1/crons/search", filter);
    expect(found.status).toBe(200);
    return (found.body.crons as Array<{ id: string }>).map(cron => cron.id).sort();
  };
  const count = async (filter: unknown) => (await call("/studio/v1/crons/count", filter)).body.count;
  expect(await ids({ metadata: { team: "a" } })).toEqual([a]);
  expect(await ids({ metadata: { team: "b", tier: 1 } })).toEqual([b]);
  expect(await ids({ metadata: { team: "b", tier: 2 } })).toEqual([]);
  expect(await ids({ metadata: {} })).toEqual([a, b, none].sort());
  expect(await ids({ metadata: { toString: "x" } })).toEqual([]);
  expect(await count({ metadata: { team: "b" } })).toBe(1);
  expect(await count({ metadata: { team: "c" } })).toBe(0);
  const bad = await call("/studio/v1/crons/search", { metadata: ["team"] });
  expect(bad.status).toBe(400);
  expect(JSON.stringify(bad.body)).toContain("metadata");
}, 60_000);
