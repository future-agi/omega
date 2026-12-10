// A schedule that names a preset needs read on it (assistants:read, getPreset); run-now answers a caller who cannot read
// that preset as an unknown schedule. Real HTTP through the front, cron mount, Studio worker and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthHandlers } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-preset-read-token-000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const CRON = { schedule: "@daily", entry: "greet", input: { name: "fixture" } };
const PRESET = "p-secret";

async function fixture(options: { policy?: boolean; makeDefault?: boolean } = {}) {
  const { policy = true, makeDefault = false } = options;
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-preset-read-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }]
  }));
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  try {
    seed.presets.create({ id: PRESET, entryId: "greet", name: "Secret greet preset", description: null, config: { model: "serve-fixture-greeter", metadata: { tag: "secret-tag-value" } }, note: null, makeDefault, at });
  } finally { seed.close(); }
  const user = (request: { principal: { kind: string; id?: string } }) => request.principal.kind === "user" ? request.principal.id : "token";
  const auth: ServeAuthHandlers = {
    "assistants:read": request => user(request) === "bob" ? { allow: true } : { allow: false, status: 404, reason: "Not found." },
    "*": () => ({ allow: true })
  };
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    ...(policy ? { auth, authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
      kind: "user" as const, id: typeof headers["x-fixture-user"] === "string" ? headers["x-fixture-user"] : "alice"
    }) } : {})
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, who = "alice", body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": who, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as Record<string, any> };
  };
  const crons = async () => (await call("GET", "/studio/v1/crons", "bob")).body.crons as Array<{ id: string }>;
  const runs = async () => (await call("GET", "/studio/v1/runs", "bob")).body.runs as unknown[];
  return { call, crons, runs };
}

const named = (id: string) => ({ ...CRON, preset: { id } });
const masked = (text: string, id: string) => text.replaceAll(id, "<id>");

it("a caller who cannot read a preset cannot create a schedule naming it; the answer matches an unknown preset's and nothing is stored", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const hidden = await f.call("POST", "/studio/v1/crons", "alice", named(PRESET));
  const missing = await f.call("POST", "/studio/v1/crons", "alice", named("p-missing"));
  expect(hidden.status).toBe(404);
  expect(hidden.body.error.code).toBe("preset_not_found");
  expect(masked(hidden.text, PRESET)).toBe(masked(missing.text, "p-missing"));
  expect(missing.status).toBe(404);
  expect(hidden.text).not.toContain("Secret");
  expect(await f.crons()).toEqual([]);
});

it("a reader creates a schedule naming it; a null preset is always allowed", { timeout: 60_000 }, async () => {
  const f = await fixture();
  expect((await f.call("POST", "/studio/v1/crons", "bob", named(PRESET))).status).toBe(201);
  expect((await f.call("POST", "/studio/v1/crons", "alice", { ...CRON, preset: null })).status).toBe(201);
  expect((await f.call("POST", "/studio/v1/crons", "alice", CRON)).status).toBe(201);
  expect(await f.crons()).toHaveLength(3);
});

it("run-now answers a non-reader of the named preset byte-for-byte as an unknown schedule and starts nothing; a reader gets 202", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const created = await f.call("POST", "/studio/v1/crons", "bob", named(PRESET));
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const refused = await f.call("POST", `/studio/v1/crons/${id}/run`, "alice", {});
  const unknown = await f.call("POST", `/studio/v1/crons/${id}-nope/run`, "alice", {});
  expect(unknown.status).toBe(404);
  expect(refused.status).toBe(unknown.status);
  expect(masked(refused.text, id)).toBe(masked(unknown.text, `${id}-nope`));
  expect(refused.text).not.toMatch(/Secret|presetIncarnation|p-secret/);
  expect(await f.runs()).toEqual([]);
  const ok = await f.call("POST", `/studio/v1/crons/${id}/run`, "bob", {});
  expect(ok.status).toBe(202);
});

it("run-now never shows a non-reader the entry's default preset", { timeout: 60_000 }, async () => {
  const f = await fixture({ makeDefault: true });
  const created = await f.call("POST", "/studio/v1/crons", "alice", CRON);
  expect(created.status).toBe(201);
  const started = await f.call("POST", `/studio/v1/crons/${created.body.id}/run`, "alice", {});
  expect(started.status).toBe(202);
  expect(started.text).not.toMatch(/Secret|presetIncarnation|p-secret/);
});

it("without auth handlers nothing changes", { timeout: 60_000 }, async () => {
  const f = await fixture({ policy: false });
  const created = await f.call("POST", "/studio/v1/crons", "alice", named(PRESET));
  expect(created.status).toBe(201);
  expect((await f.call("POST", `/studio/v1/crons/${created.body.id}/run`, "alice", {})).status).toBe(202);
});

// threadId is absent here: the schedule has no thread (it would be listed when the run has one).
const MINIMAL_KEYS = ["createdAt", "id", "status"];
const LEAKS = /p-secret|secret greet preset|secret-tag-value|vault-9|studioPreset|presetIncarnation|"source":"preset"|"preset"/i;

it("run-now answers a caller who cannot read the named preset with only the run's id and status", { timeout: 60_000 }, async () => {
  const f = await fixture();
  // A reader keeps today's full view; the non-reader's minimal view is pinned on the entry default below.
  const created = await f.call("POST", "/studio/v1/crons", "bob", named(PRESET));
  const full = await f.call("POST", `/studio/v1/crons/${created.body.id}/run`, "bob", {});
  expect(full.status).toBe(202);
  expect(full.text).toMatch(/p-secret/);
  expect(full.text).toMatch(/Secret greet preset/);
});

it("run-now on a schedule that uses the entry default answers a non-reader with only the run's id, status and thread", { timeout: 60_000 }, async () => {
  const f = await fixture({ makeDefault: true });
  const created = await f.call("POST", "/studio/v1/crons", "alice", CRON);
  const started = await f.call("POST", `/studio/v1/crons/${created.body.id}/run`, "alice", {});
  expect(started.status).toBe(202);
  expect(started.text).not.toMatch(LEAKS);
  expect(Object.keys(started.body).sort()).toEqual(MINIMAL_KEYS);
  expect(typeof started.body.id).toBe("string");
  expect(typeof started.body.status).toBe("string");
  const reader = await f.call("POST", `/studio/v1/crons/${created.body.id}/run`, "bob", {});
  expect(reader.status).toBe(202);
  expect(reader.text).toMatch(/Secret greet preset/);
  expect(Object.keys(reader.body).length).toBeGreaterThan(4);
});

it("a cron's own views never show the preset it names", { timeout: 60_000 }, async () => {
  const f = await fixture();
  const created = await f.call("POST", "/studio/v1/crons", "bob", named(PRESET));
  const id = created.body.id as string;
  const views = [created, await f.call("GET", `/studio/v1/crons/${id}`, "alice"), await f.call("GET", "/studio/v1/crons", "alice"),
    await f.call("POST", "/studio/v1/crons/search", "alice", {}), await f.call("PATCH", `/studio/v1/crons/${id}`, "alice", { paused: true })];
  for (const view of views) expect(view.text).not.toMatch(/p-secret|Secret|preset/i);
});
