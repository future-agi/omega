// searchPresets and countPresets through the real serve front, proxy, Studio worker and SQLite store, with a project
// auth policy. A policy that answers a preset list (listPresets, searchPresets, countPresets) with a `filter` scopes it to
// presets stamped into that scope; presets written without a stamp (here, the seeded ones) are never shown to it.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { SERVE_ACTION_TABLE } from "./auth/actions.js";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-search-auth-token-0000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { 'assistants:search': request => {
      const user = request.principal.id;
      if (user === 'denied') return { allow: false, status: 403, reason: 'No preset search for you.' };
      if (user === 'scoped') return { allow: true, filter: { owner: user } };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-search-auth-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [id, entryId, name] of [["p-greet", "greet", "Secret greet preset"], ["p-wait", "wait", "Secret wait preset"]]) {
    seed.presets.create({ id: id!, entryId: entryId!, name: name!, description: null, config: { metadata: { owner: "alice" } }, note: null, makeDefault: false, at });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    return { status: response.status, text: await response.text() };
  };
}

it("classifies searchPresets and countPresets like listPresets (assistants, search)", () => {
  expect(SERVE_ACTION_TABLE.searchPresets).toEqual(SERVE_ACTION_TABLE.listPresets);
  expect(SERVE_ACTION_TABLE.countPresets).toEqual(SERVE_ACTION_TABLE.listPresets);
});

it("an allowing policy searches and counts; a denying handler is 403; a filter-scoped policy never sees an unstamped preset", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const searched = await call("POST", "/studio/v1/presets/search", "alice", {});
  expect(searched.status).toBe(200);
  expect(JSON.parse(searched.text)).toMatchObject({ total: 2, presets: [{ id: "p-wait" }, { id: "p-greet" }] });
  expect(JSON.parse((await call("POST", "/studio/v1/presets/count", "alice", { entryId: "greet" })).text)).toEqual({ count: 1 });

  for (const [method, pathname, body] of [
    ["POST", "/studio/v1/presets/search", {}], ["POST", "/studio/v1/presets/count", {}], ["GET", "/studio/v1/entries/greet/presets", undefined]
  ] as const) {
    const refused = await call(method, pathname, "denied", body);
    expect([pathname, refused.status]).toEqual([pathname, 403]);
    expect(refused.text).not.toMatch(/Secret|p-greet|p-wait/);
    const scoped = await call(method, pathname, "scoped", body);
    expect([pathname, scoped.status]).toEqual([pathname, 200]);
    expect(scoped.text).not.toMatch(/Secret|p-greet|p-wait/);
  }
  expect(JSON.parse((await call("POST", "/studio/v1/presets/count", "scoped", {})).text)).toEqual({ count: 0 });
});
