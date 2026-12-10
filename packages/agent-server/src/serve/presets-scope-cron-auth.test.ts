// A schedule's preset and the entry default under a scoping policy, through the real serve front, proxy, Studio worker and
// SQLite store. A scoped caller cannot create a schedule naming another scope's preset (404, as for a missing id), and
// cannot delete the entry's one shared default preset.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-scope-cron-auth-token-0000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `root` is unscoped.
const POLICY = `
  const SCOPED = ['createCron', 'createThreadCron', 'listCrons', 'getCron', 'deleteCron', 'listPresets', 'searchPresets', 'countPresets', 'getPreset', 'deletePreset', 'createPresetVersion', 'activatePresetVersion', 'diffPresetVersions', 'setDefaultPreset', 'createRun'];
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createPreset') return user === 'root' ? { allow: true } : { allow: true, metadata: { owner: user } };
      if (SCOPED.includes(request.operationId) && user !== 'root') return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-scope-cron-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, json: (): any => JSON.parse(text) };
  };
  const preset = async (user: string, name: string, makeDefault = false) => {
    const made = await call("POST", "/studio/v1/entries/greet/presets", user, { name, config: { metadata: { team: name } }, ...(makeDefault ? { default: true } : {}) });
    expect([name, made.status, made.text]).toEqual([name, 201, made.text]);
    return made.json().id as string;
  };
  const cron = (user: string, presetId?: string) => call("POST", "/studio/v1/crons", user,
    { schedule: "* * * * *", entry: "greet", input: "Ada", ...(presetId === undefined ? {} : { preset: { id: presetId } }) });
  return { call, preset, cron };
}

it("a scoped caller cannot create a schedule naming another scope's preset (404 like a missing one)", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const id = await f.preset("alice", "Alice setting");
  const other = await f.cron("bob", id);
  const missing = await f.cron("bob", "preset_missing");
  expect([other.status, missing.status]).toEqual([404, 404]);
  expect(other.json().error.code).toBe("preset_not_found");
  expect(other.json().error.code).toBe(missing.json().error.code);
  expect(other.text).not.toMatch(/Alice setting/);
  const thread = await f.call("POST", "/studio/v1/threads", "bob", {});
  expect([thread.status, thread.text]).toEqual([201, thread.text]);
  const threadCron = await f.call("POST", `/studio/v1/threads/${thread.json().id}/crons`, "bob", { schedule: "* * * * *", input: "Ada", preset: { id } });
  expect(threadCron.status).toBe(404);
  expect((await f.call("GET", "/studio/v1/crons", "root")).json().crons).toEqual([]);
});

it("a scoped caller can create a schedule naming its own preset", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const id = await f.preset("bob", "Bob setting");
  const made = await f.cron("bob", id);
  expect([made.status, made.text]).toEqual([201, made.text]);
});

it("unscoped schedules are unchanged", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const id = await f.preset("alice", "Alice setting");
  expect((await f.cron("root", id)).status).toBe(201);
  expect((await f.cron("root")).status).toBe(201);
  expect((await f.cron("bob")).status).toBe(201);
});

it("a scoped caller cannot delete the entry's default preset", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const own = await f.preset("bob", "Bob setting");
  expect((await f.call("POST", "/studio/v1/entries/greet/presets/default", "root", { presetId: own })).status).toBe(200);
  const refused = await f.call("DELETE", `/studio/v1/presets/${own}`, "bob");
  expect([refused.status, refused.text]).toEqual([403, refused.text]);
  expect(refused.text).toContain("A scoped caller cannot change the entry's default assistant.");
  expect((await f.call("GET", "/studio/v1/entries/greet/presets", "root")).json().defaultPresetId).toBe(own);
  const spare = await f.preset("bob", "Spare");
  expect((await f.call("DELETE", `/studio/v1/presets/${spare}`, "bob")).status).toBe(200);
});
