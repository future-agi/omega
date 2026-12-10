// Real front, persisted thread ownership and forwarding; no replacement authorization.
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
const TOKEN = "e".repeat(43), at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "run-feedback-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
  }));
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
  const { seen } = await importUserModule("./auth.mjs", dir) as { seen: Array<Record<string, unknown>> };
  const call = (user: string, method: string, suffix = "") => fetch(`${server.url}/studio/v1/runs/run-1/feedback${suffix}`, {
    method, headers: { "content-type": "application/json", "x-fixture-user": user },
    ...(method === "POST" ? { body: JSON.stringify({ key: "thumbs", value: true }) } : {})
  });
  return { call, seen };
}

it("classifies feedback writes and reads without starting another run", () => {
  expect(serveActionOf("addRunFeedback")).toEqual({ resource: "runs", action: "update" });
  expect(serveActionOf("deleteRunFeedback")).toEqual({ resource: "runs", action: "update" });
  expect(serveActionOf("listRunFeedback")).toEqual({ resource: "runs", action: "read" });
  expect(startsRun("POST", "/studio/v1/runs/run-1/feedback")).toBe(false);
});

it.each([["POST", "", "addRunFeedback", "update"], ["GET", "", "listRunFeedback", "read"], ["DELETE", "/fb-1", "deleteRunFeedback", "update"]])
  ("supplies run ownership for %s and refuses a nonowner before forwarding", async (method, suffix, operationId, action) => {
    const f = await fixture();
    const forward = vi.spyOn(proxy, "forwardRequest");
    const denied = await f.call("bob", method, suffix);
    expect(denied.status).toBe(403);
    await denied.text();
    expect(forward).not.toHaveBeenCalled();
    expect(f.seen.at(-1)).toMatchObject({ operationId, resource: "runs", action,
      resourceContext: { kind: "run", state: "linked", runId: "run-1", threadId: "thread", metadata: { owner: "alice" } } });
    forward.mockClear();
    const owner = await f.call("alice", method, suffix);
    // This fixture has only an ownership link: the owner reaches Studio's missing-run response.
    expect(owner.status).toBe(404);
    expect(await owner.json()).toMatchObject({ error: { code: "not_found" } });
    expect(forward).toHaveBeenCalledOnce();
    expect(f.seen.at(-1)).toMatchObject({ operationId, principal: { id: "alice" }, resourceContext: { kind: "run", state: "linked" } });
  }, 60_000);
