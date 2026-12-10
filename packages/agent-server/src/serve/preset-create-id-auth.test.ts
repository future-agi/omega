// A version or an activation that moves a preset to another entry (LangGraph's assistants.update with graph_id) on
// `omega serve` with an auth policy needs the create decision on that entry. Deterministic fixture, no model call.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "preset-move-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url)), dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
    { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
    { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
  ], auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), `export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: headers['x-fixture-user'] }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createPreset' && user === 'mover' && request.pathname === '/studio/v1/entries/wait/presets') {
        return { allow: false, status: 403, reason: 'Not on this entry' };
      }
      return { allow: true };
    } }
  };`);
  const token = "synthetic-preset-move-auth-token-0000000000000000";
  const server = await startAgentServer({ projectPath: dir, port: 0, token, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = (user: string, method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${token}`, "x-fixture-user": user, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const create = (user: string, entryId: string, body: unknown, headers?: Record<string, string>) => call(user, "POST", `/studio/v1/entries/${entryId}/presets`, body, headers);
  const first = await create("alice", "greet", { id: "p-secret", name: "Secret", description: "private-content", config: {} });
  expect(first.status).toBe(201);
  return { call, create, original: await first.json() };
}

it("a version that moves a preset needs the create decision on the target entry", async () => {
  const { call } = await fixture();
  const moved = await call("mover", "POST", "/studio/v1/presets/p-secret/versions", { entryId: "wait" });
  expect(moved.status).toBe(403);
  expect((await (await call("alice", "GET", "/studio/v1/presets/p-secret")).json()).entryId).toBe("greet");
  // A version that stays on the entry, and a move by a caller allowed there, go through.
  expect((await call("mover", "POST", "/studio/v1/presets/p-secret/versions", { name: "Renamed" })).status).toBe(201);
  expect((await call("alice", "POST", "/studio/v1/presets/p-secret/versions", { entryId: "wait" })).status).toBe(201);
}, 60_000);

it("activating a version that moves the preset back needs the create decision on that entry", async () => {
  const { call, create } = await fixture();
  expect((await create("alice", "wait", { id: "p-back", name: "Back", config: {} })).status).toBe(201);
  expect((await call("alice", "POST", "/studio/v1/presets/p-back/versions", { entryId: "greet" })).status).toBe(201);
  const refused = await call("mover", "POST", "/studio/v1/presets/p-back/activate", { version: 1 });
  expect(refused.status).toBe(403);
  expect((await (await call("alice", "GET", "/studio/v1/presets/p-back")).json()).entryId).toBe("greet");
  // Activating the version that keeps it where it is goes through.
  expect((await call("mover", "POST", "/studio/v1/presets/p-back/activate", { version: 2 })).status).toBe(200);
}, 60_000);
