// A row kept from a run's step is owner-checked as the row's preview (previewDatasetRow). If the front cannot resolve
// that operation for the preview path (a rename, build skew), it refuses with 403 instead of letting the row through.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@omega/studio-protocol", async (importOriginal) => {
  const real = await importOriginal<typeof import("@omega/studio-protocol")>();
  return { ...real, findOperation: (method: string, pathname: string) =>
    method === "get" && /^\/studio\/v1\/runs\/[^/]+\/test-row$/.test(pathname) ? undefined : real.findOperation(method, pathname) };
});
const { startAgentServer } = await import("../agent-server.js");

const FIXTURE = fileURLToPath(new URL("../../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../../.omega/", import.meta.url));
const TOKEN = "synthetic-dataset-step-row-operation-token-0000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("refuses a step row with 403 when the preview operation cannot be found, and writes nothing", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "dataset-step-row-operation-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `export const auth = { authenticate: () => ({ kind: 'user', id: 'alice' }), auth: { '*': () => ({ allow: true }) } };`);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const refused = await call("POST", "/studio/v1/datasets/mine/rows", { step: { runId: "no-such-run", nodeId: "greeter" } });
  expect(refused.status).toBe(403);
  expect((await call("GET", "/studio/v1/datasets/mine")).status).toBe(404);
  // A plain row is not affected.
  expect((await call("POST", "/studio/v1/datasets/mine/rows", { input: "a", output: "b" })).status).toBe(201);
}, 60_000);
