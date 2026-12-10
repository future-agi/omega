// The front decides on one path and Studio must receive that same path. Real startAgentServer, real persisted rows, real worker;
// a policy that denies bob every thread alice owns. Raw request targets go out byte for byte (fetch would normalize them).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-front-path-hardening-deployment-token-0000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "front-path-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), `
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return (context.state === 'found' || context.state === 'linked') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread", entryId: "greet", name: "fixture", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.threads.create({ id: "a/b", entryId: null, name: "slash", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const raw = (target: string, user: string, method = "GET") => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const url = new URL(server.url);
    const req = http.request({ host: url.hostname, port: url.port, method, path: target, headers: { "x-fixture-user": user, authorization: `Bearer ${TOKEN}` } }, res => {
      let body = ""; res.setEncoding("utf8"); res.on("data", chunk => { body += chunk; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject); req.end();
  });
  return { raw };
}

// Variants of alice's thread "thread" (and of "a/b") that a router decoding or normalizing differently might still match.
const VARIANTS = [
  "/studio/v1/threads/thread/state", "/studio/v1/threads/thread", "/studio/v1/threads/thread/",
  "/studio/v1/%74hreads/thread", "/studio/v1/threads/%74hread", "/studio/v1/threads/thread%2Fstate", "/studio/v1/threads%2Fthread",
  "//studio/v1/threads/thread/state", "/studio//v1/threads/thread", "/studio/v1//threads/thread",
  "/studio/v1/./threads/thread", "/studio/v1/x/../threads/thread", "/studio/v1/threads/thread/.",
  "/studio/v1/Threads/thread", "/STUDIO/V1/threads/thread",
  "/studio/v1/threads/thread;x=1", "/studio/v1/threads/thread%3Fx=1", "/studio/v1/threads/thread%3f/state", "/studio/v1/threads/thread%00",
  "/studio/v1/threads/a%2Fb", "/studio/v1/threads/a%2fb", "/studio/v1/threads/a%2Fb/state", "/studio/v1/threads/a/b", "/studio/v1/threads/a%252Fb"
];

it("every raw variant of another user's thread is refused (403/404) and nothing reaches Studio for bob", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  for (const target of VARIANTS) {
    forward.mockClear();
    const answer = await f.raw(target, "bob");
    expect([403, 404], `${target} -> ${answer.status} ${answer.body}`).toContain(answer.status);
    expect(answer.body, target).not.toContain("fixture");
    for (const call of forward.mock.calls) expect(call[2].upstream.path ?? call[0].url, target).not.toMatch(/thread/);
  }
}, 60_000);

it("the owner's own recognized request still answers", async () => {
  const f = await fixture();
  expect((await f.raw("/studio/v1/threads/thread", "alice")).status).toBe(200);
  expect((await f.raw("/studio/v1/threads/a%2Fb", "alice")).status).toBe(200);
}, 60_000);

it("a request the front decided on reaches Studio as the decided path plus the original query, and a path no operation matches never reaches Studio", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  expect((await f.raw("/studio/v1/./threads/thread?x=1%2F2", "alice")).status).toBe(200);
  expect(forward).toHaveBeenCalledOnce();
  expect(forward.mock.calls[0]![2].upstream.path).toBe("/studio/v1/threads/thread?x=1%2F2");
  forward.mockClear();
  const unknown = await f.raw("/studio/v1/%74hreads/thread", "alice");
  expect(unknown.status).toBe(404);
  expect(JSON.parse(unknown.body).error.code).toBe("not_found");
  expect(forward).not.toHaveBeenCalled();
}, 60_000);
