// A caller without assistants:read cannot run with a preset whose details are hidden from them: the run's own views (detail, state,
// history, stream, traces, exports) would hand the hidden instructions back. The refusal is the answer for an unknown preset id, and a
// hidden entry default is not picked up. Through the real serve front, proxy, Studio worker and SQLite store.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-hidden-run-token-0000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example. `blind` may not read assistants.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'reader' }),
    auth: { assistants: request => {
      if (request.principal.id === 'blind' && request.action === 'read') return { allow: false, status: 403, reason: 'No assistant read.' };
      return { allow: true };
    } }
  };
`;

async function fixture(makeDefault = false) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-hidden-run-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.presets.create({ id: "p-secret", entryId: "greet", name: "Secret assistant", description: "d", config: { metadata: { team: "secret" } }, note: null, makeDefault, at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    return { status: response.status, text, headers: response.headers };
  };
}

const run = (call: Awaited<ReturnType<typeof fixture>>, user: string, preset: { id: string } | null) =>
  call("POST", "/studio/v1/runs", user, { entry: "greet", input: "Ada", preset });

it("a caller who cannot read a preset's details is refused its run exactly as an unknown id is", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const hidden = await run(call, "blind", { id: "p-secret" });
  const unknown = await run(call, "blind", { id: "p-unknown" });
  expect(hidden.status).toBe(404);
  // Byte for byte, the unknown id's answer with the id the caller named.
  expect(hidden.text).toBe(unknown.text.replaceAll("p-unknown", "p-secret"));
  expect(hidden.headers.get("content-type")).toBe(unknown.headers.get("content-type"));
  expect(hidden.text).not.toMatch(/Secret assistant|team/);
  const batch = await call("POST", "/studio/v1/runs/batch", "blind", { runs: [{ entry: "greet", input: "Ada", preset: { id: "p-secret" } }] });
  const batchUnknown = await call("POST", "/studio/v1/runs/batch", "blind", { runs: [{ entry: "greet", input: "Ada", preset: { id: "p-unknown" } }] });
  expect([batch.status, batch.text]).toEqual([batchUnknown.status, batchUnknown.text.replaceAll("p-unknown", "p-secret")]);
  const stream = await call("POST", "/studio/v1/runs/stream", "blind", { entry: "greet", input: "Ada", preset: { id: "p-secret" } });
  const streamUnknown = await call("POST", "/studio/v1/runs/stream", "blind", { entry: "greet", input: "Ada", preset: { id: "p-unknown" } });
  expect([stream.status, stream.text]).toEqual([streamUnknown.status, streamUnknown.text.replaceAll("p-unknown", "p-secret")]);
});

it("a caller who may read the preset runs with it", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const readable = await run(call, "reader", { id: "p-secret" });
  expect(readable.status).toBe(200);
  expect(readable.text).toContain("p-secret");
});

it("an entry default the caller cannot read is not picked up", { timeout: 60_000 }, async () => {
  const call = await fixture(true);
  const blind = await call("POST", "/studio/v1/runs", "blind", { entry: "greet", input: "Ada" });
  expect(blind.status).toBe(200);
  expect(blind.text).not.toContain("p-secret");
  const reader = await call("POST", "/studio/v1/runs", "reader", { entry: "greet", input: "Ada" });
  expect(reader.text).toContain("p-secret");
});
