// A resolve that carries a state `update` (LangGraph's Command(resume, update)) through the real front, a policy, Studio
// and a SQLite store: the resolve keeps its own action (runs:update), and the update additionally needs the permission
// updateThreadState needs (runs:create). A caller allowed to resolve but not to write state gets 403 and nothing is
// forwarded; the same resolve without an update is admitted as before.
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
const TOKEN = "synthetic-interrupt-update-deploy-token-000000000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "interrupt-update-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // A deterministic header identity; the policy lets everyone resolve (runs:update) and nobody write state (runs:create).
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: () => ({ kind: 'user', id: 'alice' }),
      auth: {
        'runs:create': request => { seen.push(request); return { allow: false, status: 404, reason: 'policy-secret-reason' }; },
        '*': request => { seen.push(request); return { allow: true }; }
      }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread-a", entryId: "greet", name: "alice", metadata: {}, createdAt: at, updatedAt: at });
  seed.threads.link({ runId: "run-a", threadId: "thread-a", entryId: "greet", createdAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const post = (pathname: string, body: unknown) => fetch(`${server.url}${pathname}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  return { seen, post };
}

it("asks for updateThreadState's permission too when a resolve carries an update, and refuses (403) without forwarding", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const single = await f.post("/studio/v1/interrupts/run-a:wait:ask/resolve", { decision: "answer", answer: "yes", update: { plan: "B" } });
  // One fixed answer: neither the policy's status (404) nor its reason reaches the caller.
  expect(single.status).toBe(403);
  expect(await single.text()).not.toContain("policy-secret-reason");
  // The state write's permission, asked exactly as updateThreadState on this interrupt's thread.
  expect(f.seen.at(-1)).toMatchObject({ operationId: "updateThreadState", ...serveActionOf("updateThreadState"),
    pathname: "/studio/v1/threads/thread-a/state", resourceContext: { kind: "thread", state: "found", threadId: "thread-a" } });
  const batch = await f.post("/studio/v1/interrupts/resolve", { resolutions: [
    { interruptId: "run-a:wait:ask", decision: "answer", answer: "yes" },
    { interruptId: "run-a:wait:other", decision: "answer", answer: "no", update: { plan: "B" } }
  ] });
  expect(batch.status).toBe(403);
  expect(f.seen.at(-1)).toMatchObject({ ...serveActionOf("updateThreadState"), operationId: "updateThreadState", pathname: "/studio/v1/threads/thread-a/state" });
  expect(forward).not.toHaveBeenCalled();
}, 60_000);

it("admits the same resolve without an update, asking only the resolve's own action", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const plain = await f.post("/studio/v1/interrupts/run-a:wait:ask/resolve", { decision: "answer", answer: "yes" });
  expect(plain.status).not.toBe(403);
  expect(f.seen.map((request) => request.action)).not.toContain(serveActionOf("updateThreadState")!.action);
  expect(forward).toHaveBeenCalledTimes(1);
}, 60_000);
