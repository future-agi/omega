// A run's preset use and the entry default under a scoping policy, through the real serve front, proxy, Studio worker and
// SQLite store. A scoped caller cannot run with another scope's preset (404, as for a missing id), does not pick up a
// default its scope does not cover, and cannot change the entry's one shared default.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-scope-run-auth-token-0000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `root` is unscoped.
const POLICY = `
  const SCOPED = ['createRun', 'createRunBatch', 'listPresets', 'searchPresets', 'countPresets', 'getPreset', 'deletePreset', 'createPresetVersion', 'activatePresetVersion', 'diffPresetVersions', 'setDefaultPreset'];
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createPreset') return user === 'root' ? { allow: true } : { allow: true, metadata: { owner: user } };
      // A stateless run create that carries a filter must stamp metadata satisfying it (the create-stamp rule), so the scoped
      // caller's stateless runs stamp their own owner.
      if (SCOPED.includes(request.operationId) && user !== 'root') return { allow: true, filter: { owner: user }, ...(request.operationId === 'createRun' || request.operationId === 'createRunStream' ? { metadata: { owner: user } } : {}) };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-scope-run-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
    const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, user: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  const create = async (user: string, name: string, extra: Record<string, string> = {}, config: unknown = { metadata: { team: name } }, makeDefault = false) => {
    const made = await call("POST", "/studio/v1/entries/greet/presets", user, { name, config, ...(makeDefault ? { default: true } : {}) }, extra);
    expect([name, made.status, made.text]).toEqual([name, 201, made.text]);
    return made.json().id as string;
  };
  const run = (user: string, preset?: { id: string }) => call("POST", "/studio/v1/runs", user, { entry: "greet", input: "Ada", ...(preset === undefined ? {} : { preset }) });
  const listed = async (user: string) => (await call("GET", "/studio/v1/entries/greet/presets", user)).json().presets.map((p: { id: string }) => p.id).sort() as string[];
  const searched = async (user: string, body: unknown = {}) => (await call("POST", "/studio/v1/presets/search", user, body)).json() as { presets: { id: string }[]; total: number };
  const counted = async (user: string, body: unknown = {}) => (await call("POST", "/studio/v1/presets/count", user, body)).json().count as number;
  return { call, create, run, listed };
}

it("a scoped run cannot use another scope's preset (404 like a missing one)", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const id = await f.create("alice", "Alice setting");
  const mine = await f.run("alice", { id });
  expect(mine.status).toBe(200);
  expect(mine.text).toContain(id);
  const other = await f.run("bob", { id });
  const missing = await f.run("bob", { id: "preset_missing" });
  expect([other.status, missing.status]).toEqual([404, 404]);
  expect(other.json().error.code).toBe(missing.json().error.code);
  expect(other.text).not.toMatch(/Alice setting/);
  const batch = await f.call("POST", "/studio/v1/runs/batch", "bob", { runs: [{ entry: "greet", input: "Ada", preset: { id } }] });
  expect(batch.status).toBe(404);
  expect(batch.text).not.toMatch(/Alice setting/);
});

it("a scoped run does not pick up a default it does not cover", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const root = await f.create("root", "Root default", {}, { metadata: { team: "root" } }, true);
  const bob = await f.run("bob");
  expect(bob.status).toBe(200);
  expect(bob.text).not.toContain(root);
  const own = await f.create("bob", "Bob setting");
  const covered = await f.run("bob", { id: own });
  expect(covered.status).toBe(200);
  expect(covered.text).toContain(own);
  expect((await f.call("GET", "/studio/v1/entries/greet/presets", "bob")).json().defaultPresetId).toBeNull();
});

it("a scoped caller cannot change the entry default", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const own = await f.create("bob", "Bob setting");
  const line = "A scoped caller cannot change the entry's default assistant.";
  for (const presetId of [own, null]) {
    const refused = await f.call("POST", "/studio/v1/entries/greet/presets/default", "bob", { presetId });
    expect([presetId, refused.status]).toEqual([presetId, 403]);
    expect(refused.text).toContain(line);
  }
  const before = (await f.listed("bob")).length;
  const created = await f.call("POST", "/studio/v1/entries/greet/presets", "bob", { name: "Wants default", config: { metadata: { team: "x" } }, default: true });
  expect(created.status).toBe(403);
  expect(created.text).toContain(line);
  expect((await f.listed("bob")).length).toBe(before);
  expect((await f.call("GET", "/studio/v1/entries/greet/presets", "root")).json().defaultPresetId).toBeNull();
});

it("unscoped runs and defaults are unchanged", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const id = await f.create("root", "Root default", {}, { metadata: { team: "root" } }, true);
  expect((await f.call("GET", "/studio/v1/entries/greet/presets", "root")).json().defaultPresetId).toBe(id);
  const run = await f.run("root");
  expect(run.status).toBe(200);
  expect(run.text).toContain(id);
  const other = await f.create("root", "Second");
  expect((await f.call("POST", "/studio/v1/entries/greet/presets/default", "root", { presetId: other })).status).toBe(200);
  expect((await f.call("POST", "/studio/v1/entries/greet/presets/default", "root", { presetId: null })).status).toBe(200);
});
