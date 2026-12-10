// A resolve's state `update` is decided exactly as updateThreadState is (lens #4176 P2-5): operationId "updateThreadState",
// path /studio/v1/threads/{thread}/state, and the interrupt's THREAD as the resource, so a policy keyed on any of them
// allows or denies the update as it would the state write itself. Real front, policy and SQLite store; no live provider.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { serveActionOf } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-interrupt-thread-auth-token-000000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "interrupt-update-thread-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // State writes are allowed only as updateThreadState on the owner's thread; everything else is allowed.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: {
        'runs:create': request => {
          seen.push(request);
          const c = request.resourceContext;
          return request.operationId === 'updateThreadState' && c && c.kind === 'thread' && c.state === 'found' && c.metadata.owner === 'alice'
            ? { allow: true } : { allow: false, status: 403, reason: 'not a state write on your thread' };
        },
        '*': () => ({ allow: true })
      }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [thread, run, owner] of [["thread-a", "run-a", "alice"], ["thread-b", "run-b", "bob"]] as const) {
    seed.threads.create({ id: thread, entryId: "greet", name: owner, metadata: { owner }, createdAt: at, updatedAt: at });
    seed.threads.link({ runId: run, threadId: thread, entryId: "greet", createdAt: at });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const post = (pathname: string, body: unknown) => fetch(`${server.url}${pathname}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  return { seen, post };
}

it("decides an update as updateThreadState on the interrupt's thread: allowed on the caller's thread, 403 on another's", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const own = await f.post("/studio/v1/interrupts/run-a:wait:ask/resolve", { decision: "answer", answer: "yes", update: { plan: "B" } });
  expect(own.status).not.toBe(403);
  expect(f.seen.at(-1)).toMatchObject({ operationId: "updateThreadState", ...serveActionOf("updateThreadState"), method: "POST",
    pathname: "/studio/v1/threads/thread-a/state", resourceContext: { kind: "thread", state: "found", threadId: "thread-a" } });
  expect(forward).toHaveBeenCalledTimes(1);
  const foreign = await f.post("/studio/v1/interrupts/resolve", { resolutions: [
    { interruptId: "run-b:wait:ask", decision: "answer", answer: "no", update: { plan: "B" } }
  ] });
  expect(foreign.status).toBe(403);
  expect(f.seen.at(-1)).toMatchObject({ operationId: "updateThreadState", pathname: "/studio/v1/threads/thread-b/state" });
  expect(forward).toHaveBeenCalledTimes(1);
}, 60_000);
