// setDefaultPreset through the real serve front, proxy, Studio worker and SQLite store, with a project auth policy.
// The route decides assistants:read (getPreset) and assistants:update (updatePreset) on the TARGET preset as well as the
// entry, and answers with the minimal {entryId, presetId, version}. A caller who may not read or update the target, an
// unknown id and a preset of another entry all get one byte-identical 404.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-default-gate-token-000000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { assistants: request => {
      const user = request.principal.id;
      if (user === 'updater' && request.operationId === 'getPreset') return { allow: false, status: 403, reason: 'No preset read.' };
      if (user === 'reader' && request.operationId === 'updatePreset') return { allow: false, status: 403, reason: 'No preset update.' };
      if (user === 'creator' && request.operationId === 'setDefaultPreset') return { allow: false, status: 403, reason: 'No default change.' };
      return { allow: true };
    } }
  };
`;

// The same identities with an auth function and no per-operation handlers.
const BARE_POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' })
  };
`;

async function fixture(policy = POLICY) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-default-gate-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), policy);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [id, entryId, name] of [["p-greet", "greet", "Secret greet preset"], ["p-wait", "wait", "Secret wait preset"]]) {
    seed.presets.create({ id: id!, entryId: entryId!, name: name!, description: null, config: { metadata: { owner: "alice" } }, note: null, makeDefault: false, at });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (user: string, entryId: string, presetId: string | null) => {
    const response = await fetch(`${server.url}/studio/v1/entries/${entryId}/presets/default`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" },
      body: JSON.stringify({ presetId }), signal: AbortSignal.timeout(15_000)
    });
    const headers = Object.fromEntries([...response.headers.entries()].filter(([name]) => name !== "date"));
    return { status: response.status, headers, text: await response.text() };
  };
  /** The raw header lines, in the order the server wrote them, and the body bytes; the Date line is dropped. */
  const raw = async (user: string, entryId: string, presetId: string | null) => {
    const body = JSON.stringify({ presetId });
    const request = `POST /studio/v1/entries/${entryId}/presets/default HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${TOKEN}\r\nx-fixture-user: ${user}\r\n`
      + `content-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = net.connect({ host: "127.0.0.1", port: Number(new URL(server.url).port) }, () => socket.write(request));
      socket.setTimeout(15_000, () => { socket.destroy(); reject(new Error("raw read timed out")); });
      socket.on("data", (chunk) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks))).on("error", reject);
    });
    const text = bytes.toString("latin1");
    const split = text.indexOf("\r\n\r\n");
    const lines = text.slice(0, split).split("\r\n").filter((line) => !/^date:/i.test(line));
    return { lines, body: text.slice(split + 4) };
  };
  /** The audit receipts, read as a caller of the project. */
  const receipts = async (user: string) => {
    const response = await fetch(`${server.url}/studio/v1/receipts`, { headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user }, signal: AbortSignal.timeout(15_000) });
    return (await response.json() as { receipts: Array<{ id: string; actor: string; operationId: string; summary: string; detail: Record<string, unknown> }> }).receipts;
  };
  const create = async (user: string, entryId: string, body: Record<string, unknown>) => {
    const response = await fetch(`${server.url}/studio/v1/entries/${entryId}/presets`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000)
    });
    return { status: response.status, text: await response.text() };
  };
  const defaultOf = async (entryId: string) => {
    const response = await fetch(`${server.url}/studio/v1/entries/${entryId}/presets`, { headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": "alice" }, signal: AbortSignal.timeout(15_000) });
    return (await response.json() as { defaultPresetId: string | null }).defaultPresetId;
  };
  return Object.assign(call, { receipts, raw, create, defaultOf });
}

it("a caller with read and update sets the default and receives only entryId, presetId and version", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const set = await call("alice", "greet", "p-greet");
  expect(set.status).toBe(200);
  expect(JSON.parse(set.text)).toEqual({ entryId: "greet", presetId: "p-greet", version: 1 });
  expect(set.text).not.toMatch(/Secret|config|versions|options/);
  const cleared = await call("alice", "greet", null);
  expect([cleared.status, JSON.parse(cleared.text)]).toEqual([200, { entryId: "greet", presetId: null, version: null }]);
});

it("an update-only caller cannot set the default and receives no config", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const refused = await call("updater", "greet", "p-greet");
  expect(refused.status).toBe(404);
  expect(refused.text).not.toMatch(/Secret|config|versions|p-greet/);
  const again = await call("alice", "greet", "p-greet");
  expect(again.status).toBe(200);
});

it("unknown, foreign-entry, unreadable and unupdatable presets answer byte-identical 404s", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const unknown = await call("alice", "greet", "no-such-preset");
  expect(unknown.status).toBe(404);
  expect(JSON.parse(unknown.text).error).toEqual({ code: "preset_not_found", message: expect.any(String) });
  const others = [await call("alice", "greet", "p-wait"), await call("updater", "greet", "p-greet"), await call("reader", "greet", "p-greet"), await call("updater", "greet", "other-unknown")];
  for (const other of others) expect(other).toEqual(unknown);
});

it("the four 404 cases carry the same header set, names and values, as one another and as the success", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const unknown = await call("alice", "greet", "no-such-preset");
  const foreign = await call("alice", "greet", "p-wait");
  const unreadable = await call("updater", "greet", "p-greet");
  const unupdatable = await call("reader", "greet", "p-greet");
  expect(unknown.headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  for (const refused of [foreign, unreadable, unupdatable]) expect(refused.headers).toEqual(unknown.headers);
  const success = await call("alice", "greet", "p-greet");
  expect(success.status).toBe(200);
  expect(success.headers["cache-control"]).toBe("no-store");
  expect(success.headers["x-content-type-options"]).toBe("nosniff");
  // Only the success differs: it carries its write receipt, and its body has its own length.
  const shared = (headers: Record<string, string>) => Object.keys(headers).filter((name) => name !== "content-length" && name !== "studio-receipt-id").sort();
  expect(shared(success.headers)).toEqual(shared(unknown.headers));
});

it("with an auth function and no handlers, an unknown and a foreign-entry preset answer the same headers and bytes", { timeout: 60_000 }, async () => {
  const call = await fixture(BARE_POLICY);
  const unknown = await call("alice", "greet", "no-such-preset");
  const foreign = await call("alice", "greet", "p-wait");
  expect(unknown.status).toBe(404);
  expect(unknown.headers).toMatchObject({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
  expect(foreign).toEqual(unknown);
});

it("a set and a clear each leave a receipt that names the actor and the entry", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const set = await call("carol", "greet", "p-greet");
  const cleared = await call("dave", "greet", null);
  const rows = (await call.receipts("alice")).filter((row) => row.operationId === "setDefaultPreset");
  const forSet = rows.find((row) => row.id === set.headers["studio-receipt-id"]);
  const forClear = rows.find((row) => row.id === cleared.headers["studio-receipt-id"]);
  expect(forSet).toMatchObject({ actor: "user:carol", detail: { entryId: "greet", presetId: "p-greet" } });
  expect(forClear).toMatchObject({ actor: "user:dave", detail: { entryId: "greet", presetId: null } });
  expect(Object.keys(forClear!.detail).sort()).toEqual(Object.keys(forSet!.detail).sort());
  for (const row of [forSet!, forClear!]) expect(row.summary).not.toMatch(/greet|p-greet/);
});

it("clearing an entry with no default answers exactly as clearing one that has a default", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const none = await call("alice", "greet", null);
  await call("alice", "greet", "p-greet");
  const had = await call("alice", "greet", null);
  const withoutVarying = (answer: typeof none) => ({ ...answer, headers: { ...answer.headers, "studio-receipt-id": undefined } });
  expect(none.status).toBe(200);
  expect(withoutVarying(none).headers).toEqual(withoutVarying(had).headers);
  expect(none.text).toBe(had.text);
  expect(none.headers["studio-receipt-id"]).toBeDefined();
  expect(had.headers["studio-receipt-id"]).toBeDefined();
});

for (const [label, policy] of [["with handlers", POLICY], ["without handlers", BARE_POLICY]] as const) {
  it(`the 404 cases write the same header lines in the same order and the same bytes (${label})`, { timeout: 60_000 }, async () => {
    const call = await fixture(policy);
    const unknown = await call.raw("alice", "greet", "no-such-preset");
    expect(unknown.lines[0]).toBe("HTTP/1.1 404 Not Found");
    const cases = [await call.raw("alice", "greet", "p-wait")];
    if (policy === POLICY) cases.push(await call.raw("updater", "greet", "p-greet"), await call.raw("reader", "greet", "p-greet"));
    for (const other of cases) expect(other).toEqual(unknown);
  });
}

const NEW_CONFIG = { metadata: { owner: "creator" } };

it("a caller who may create presets but not change the default cannot make a new preset the default", { timeout: 60_000 }, async () => {
  const call = await fixture();
  const entryRefusal = await call("creator", "greet", null);
  expect(entryRefusal.status).toBe(403);
  const refused = await call.create("creator", "greet", { id: "p-new", name: "New", config: NEW_CONFIG, default: true });
  // Refused in the shape the default route gives a caller denied on the entry, and nothing is created.
  expect([refused.status, refused.text]).toEqual([entryRefusal.status, entryRefusal.text]);
  expect(await call.defaultOf("greet")).toBeNull();
  // Nothing was created: the id is still free.
  expect((await call.create("alice", "greet", { id: "p-new", name: "New", config: NEW_CONFIG })).status).toBe(201);
});

it("the same caller creates a preset that is not the default, and a caller with the update decision creates the default", { timeout: 60_000 }, async () => {
  const call = await fixture();
  for (const body of [{ id: "p-plain", name: "Plain", config: NEW_CONFIG }, { id: "p-false", name: "False", config: NEW_CONFIG, default: false }]) {
    const made = await call.create("creator", "greet", body);
    expect(made.status).toBe(201);
  }
  expect(await call.defaultOf("greet")).toBeNull();
  const made = await call.create("alice", "greet", { id: "p-def", name: "Def", config: NEW_CONFIG, default: true });
  expect(made.status).toBe(201);
  expect(await call.defaultOf("greet")).toBe("p-def");
});
