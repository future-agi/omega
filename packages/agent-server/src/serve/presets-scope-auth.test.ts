// Scoped presets through the real serve front, proxy, Studio worker and SQLite store, with a project auth policy that
// stamps a preset's owner on create and scopes every preset list and by-id operation to it. A scoped caller never sees,
// counts, finds or reaches another scope's preset, nor one written before presets were stamped.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-scope-auth-token-00000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `root` is unscoped.
const POLICY = `
  const SCOPED = ['listPresets', 'searchPresets', 'countPresets', 'getPreset', 'deletePreset', 'createPresetVersion', 'activatePresetVersion', 'diffPresetVersions', 'setDefaultPreset'];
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

async function fixture(otherEntry = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-scope-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  // A preset written before presets were stamped, or by a server-internal caller: no stamp.
  const seed = await StudioDevStore.open({ location: storePath });
  seed.presets.create({ id: "p-legacy", entryId: "greet", name: "Legacy secret", description: null, config: { metadata: { owner: "alice" } }, note: null, makeDefault: false, at });
  // Stamped for alice but held by another entry: a do_nothing create on greet must not confirm or show it.
  if (otherEntry) seed.presets.create({ id: "p-other-entry", entryId: "env-probe", name: "Other entry secret", description: null, config: {}, note: null, makeDefault: false, at, stamp: { owner: "alice" } });
  seed.close();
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
  const create = async (user: string, name: string, extra: Record<string, string> = {}, config: unknown = { metadata: { team: name } }) => {
    const made = await call("POST", "/studio/v1/entries/greet/presets", user, { name, config }, extra);
    expect([name, made.status, made.text]).toEqual([name, 201, made.text]);
    return made.json().id as string;
  };
  const listed = async (user: string) => (await call("GET", "/studio/v1/entries/greet/presets", user)).json().presets.map((p: { id: string }) => p.id).sort() as string[];
  const searched = async (user: string, body: unknown = {}) => (await call("POST", "/studio/v1/presets/search", user, body)).json() as { presets: { id: string }[]; total: number };
  const counted = async (user: string, body: unknown = {}) => (await call("POST", "/studio/v1/presets/count", user, body)).json().count as number;
  return { call, create, listed, searched, counted };
}

it("a scoped allow stamps a new preset for its owner, and a request cannot set the stamp", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const forged = { "x-omega-thread-stamp": JSON.stringify({ owner: "mallory" }) };
  const id = await f.create("alice", "Mine", forged, { metadata: { owner: "mallory" } });
  expect(await f.listed("alice")).toEqual([id]);
  expect(await f.listed("mallory")).toEqual([]);
  expect((await f.call("GET", `/studio/v1/presets/${id}`, "alice")).status).toBe(200);
});

it("a scoped list shows, finds and counts only matching presets", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const a1 = await f.create("alice", "Alice one"), a2 = await f.create("alice", "Alice two"), b1 = await f.create("bob", "Bob one");
  expect(await f.listed("alice")).toEqual([a1, a2].sort());
  expect(await f.listed("bob")).toEqual([b1]);
  const found = await f.searched("alice");
  expect(found.total).toBe(2);
  expect(found.presets.map((p) => p.id).sort()).toEqual([a1, a2].sort());
  expect((await f.searched("alice", { name: "bob" })).total).toBe(0);
  expect((await f.searched("alice", { entryId: "greet", metadata: { team: "Bob one" } })).presets).toEqual([]);
  expect(await f.counted("alice")).toBe(2);
  expect(await f.counted("bob")).toBe(1);
  expect(await f.counted("alice", { name: "bob" })).toBe(0);
});

it("an unscoped list is unchanged: it shows every preset, stamped or not", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const a1 = await f.create("alice", "Alice one"), b1 = await f.create("bob", "Bob one");
  expect(await f.listed("root")).toEqual([a1, b1, "p-legacy"].sort());
  expect((await f.searched("root")).total).toBe(3);
  expect(await f.counted("root")).toBe(3);
});

it("a preset written before presets were stamped is never shown, found, counted or reached under a scope", { timeout: 60_000 }, async () => {
  const f = await fixture();
  await f.create("alice", "Alice one");
  expect(await f.listed("alice")).not.toContain("p-legacy");
  expect((await f.searched("alice", { name: "Legacy" })).total).toBe(0);
  expect(await f.counted("alice", { name: "Legacy" })).toBe(0);
  const reached = await f.call("GET", "/studio/v1/presets/p-legacy", "alice");
  expect(reached.status).toBe(404);
  expect(reached.text).not.toMatch(/Legacy secret/);
  expect((await f.call("DELETE", "/studio/v1/presets/p-legacy", "alice")).status).toBe(404);
  expect((await f.call("GET", "/studio/v1/presets/p-legacy", "root")).status).toBe(200);
});

it("one scope cannot read, change or delete another scope's preset by id", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const id = await f.create("alice", "Alice one");
  const config = { metadata: { team: "changed" } };
  for (const [method, pathname, body] of [
    ["GET", `/studio/v1/presets/${id}`, undefined], ["DELETE", `/studio/v1/presets/${id}`, undefined],
    ["POST", `/studio/v1/presets/${id}/versions`, { config }], ["POST", `/studio/v1/presets/${id}/activate`, { version: 1 }],
    ["GET", `/studio/v1/presets/${id}/diff?from=1&to=1`, undefined]
  ] as const) {
    const refused = await f.call(method, pathname, "bob", body);
    expect([method, pathname, refused.status]).toEqual([method, pathname, 404]);
    expect(refused.text).not.toMatch(/Alice one/);
  }
  const defaulted = await f.call("POST", "/studio/v1/entries/greet/presets/default", "bob", { presetId: id });
  // A scoped caller cannot change the entry's shared default at all (403), whatever preset it names.
  expect(defaulted.status).toBe(403);
  expect(defaulted.text).not.toMatch(/Alice one/);
  expect((await f.call("GET", `/studio/v1/presets/${id}`, "alice")).json().latestVersion).toBe(1);
  expect(await f.listed("alice")).toEqual([id]);
});

it("createPreset ifExists do_nothing answers with the preset only to the scope that owns it, else a bare 409", { timeout: 60_000 }, async () => {
  const f = await fixture(true);
  const id = await f.create("alice", "Alice one");
  const again = (user: string, presetId: string) => f.call("POST", "/studio/v1/entries/greet/presets", user, { id: presetId, name: "Retry", config: { metadata: { team: "Retry" } }, ifExists: "do_nothing" });
  const own = await again("alice", id);
  expect([200, 201]).toContain(own.status);
  expect(own.json()).toMatchObject({ id, name: "Alice one" });
  for (const [user, presetId] of [["bob", id], ["alice", "p-legacy"], ["alice", "p-other-entry"]] as const) {
    const refused = await again(user, presetId);
    expect([user, presetId, refused.status]).toEqual([user, presetId, 409]);
    expect(refused.json().error.code).toBe("preset_exists");
    expect(refused.text).not.toMatch(/Alice one|Legacy secret|Other entry secret|"latestVersion"|"entryId"/);
  }
});
