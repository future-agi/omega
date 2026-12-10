// A thread run's body is bounded by Studio's own limit (STUDIO_DEFAULT_MAX_BODY_BYTES) with auth on and with auth off: the
// front reads the body for authorization under the same bound, so the same body gets the same answer either way.
// Real startAgentServer on the serve fixture, deterministic models, real SQLite; no provider or external service.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_DEFAULT_MAX_BODY_BYTES } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-thread-run-body-bound-token-0000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(auth: boolean) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "thread-run-body-bound-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (auth) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
      entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
    }));
    await writeFile(path.join(dir, "auth.mjs"), "export const auth = { authenticate: () => ({ kind: 'user', id: 'alice' }), auth: { '*': () => ({ allow: true }) } };");
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const post = async (route: string, body: unknown) => {
    const response = await fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  expect((await post("/threads", { thread_id: "t1" })).status).toBe(200);
  return post;
}

const NATIVE = ["/studio/v1/threads/t1/runs", "/studio/v1/threads/t1/runs/stream"];
const WIRE = ["/threads/t1/runs", "/threads/t1/runs/wait"];
const padded = (bytes: number) => "x".repeat(bytes);

it("answers a thread run body past Studio's limit the same with auth on and off, whatever its size", async () => {
  const off = await serve(false), on = await serve(true);
  for (const bytes of [STUDIO_DEFAULT_MAX_BODY_BYTES + 1, 600_000, 1024 * 1024 + 1, 2 * 1024 * 1024]) {
    for (const route of NATIVE) {
      const body = { entryId: "greet", input: { name: padded(bytes) } };
      const a = await off(route, body), b = await on(route, body);
      expect(b, `${route} ${bytes}`).toEqual(a);
      expect(a.status).toBe(413);
      expect(JSON.parse(a.text).error.message).toBe(`request body exceeds ${STUDIO_DEFAULT_MAX_BODY_BYTES} bytes`);
    }
    for (const route of WIRE) {
      const body = { assistant_id: "greet", input: { name: padded(bytes) } };
      const a = await off(route, body), b = await on(route, body);
      expect(b, `${route} ${bytes}`).toEqual(a);
      expect(a.status).toBe(413);
    }
  }
});

it("accepts a thread run body within Studio's limit with auth on and off", async () => {
  const off = await serve(false), on = await serve(true);
  const body = { assistant_id: "greet", input: { name: padded(150_000) } };
  for (const post of [off, on]) expect((await post("/threads/t1/runs/wait", body)).status).toBe(200);
});
