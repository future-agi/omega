// updateRunMemory through the real front, owner policy, Studio and SQLite store; no replacement authorization.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule, StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { serveActionOf } from "./auth/actions.js";
import { startsRun } from "./front-server.js";
import * as proxy from "./proxy.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-run-memory-update-deploy-token-00000000000000";
const at = "2026-01-01T00:00:00.000Z";

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-memory-update-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
  // Header identities are deterministic test credentials; the policy requires the persisted owner of the run's thread.
  await writeFile(path.join(dir, "auth.mjs"), `
    export const seen = [];
    export const auth = {
      authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] === 'bob' ? 'bob' : 'alice' }),
      auth: { '*': request => {
        seen.push(request);
        const context = request.resourceContext;
        if (!context || context.kind === 'unsupported') return { allow: true };
        return context.state === 'linked' && Object.hasOwn(context.metadata, 'owner') && context.metadata.owner === request.principal.id
          ? { allow: true } : { allow: false, status: 403, reason: 'Ownership required' };
      } }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.threads.create({ id: "thread", entryId: "greet", name: "fixture", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.threads.link({ runId: "run-1", threadId: "thread", entryId: "greet", createdAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, any>> };
  const edit = (user: string) => fetch(`${server.url}/studio/v1/runs/run-1/memory/rec-1`, { method: "PATCH", headers: { "content-type": "application/json", "x-fixture-user": user }, body: JSON.stringify({ content: "edited" }) });
  return { seen, edit };
}

it("classifies updateRunMemory as a run update that is not a run start", () => {
  expect(serveActionOf("updateRunMemory")).toEqual({ resource: "runs", action: "update" });
  expect(startsRun("PATCH", "/studio/v1/runs/r-1/memory/m-1")).toBe(false);
});

it("gives the owner policy the run's thread and denies a nonowner edit before forwarding", async () => {
  const f = await fixture();
  const forward = vi.spyOn(proxy, "forwardRequest");
  const denied = await f.edit("bob");
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("edited");
  expect(forward).not.toHaveBeenCalled();
  expect(f.seen.at(-1)).toMatchObject({ operationId: "updateRunMemory", resource: "runs", action: "update",
    resourceContext: { kind: "run", state: "linked", runId: "run-1", threadId: "thread", metadata: { owner: "alice" } } });
  forward.mockClear();
  // The owner is admitted: Studio answers (a linked run with no stored view or record is refused there, not by authorization).
  const owner = await f.edit("alice");
  expect(owner.status).not.toBe(403);
  expect(forward).toHaveBeenCalledOnce();
}, 60_000);
