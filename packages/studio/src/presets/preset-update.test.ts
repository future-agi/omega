// PATCH /studio/v1/presets/{presetId}: LangGraph's assistant update. Every field is optional; what is not
// given is kept. A config key given replaces that key of the ACTIVE version's config, `metadata` merges into it,
// name and description are preset-row fields (no version), and the whole write is one transaction.
import { request as httpRequest } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError, type StudioPreset } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const ADA = "Persona: Ada. Answer briefly.";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

let lastServer: { readonly url: string; readonly token: string } | undefined;

async function serve(): Promise<StudioClient> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-preset-update-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const token = "studio_preset_update_token_0000000000000000";
  const server = await startStudioServer({ project, devStore: store, token });
  cleanups.push(() => store.close(), () => server.close());
  lastServer = { url: server.url, token };
  return new StudioClient({ baseUrl: server.url, token });
}

const patch = (api: StudioClient, id: string, body: unknown) => api.send<StudioPreset>("PATCH", `/studio/v1/presets/${encodeURIComponent(id)}`, body);

/** A request whose headers go first and whose body is released later: the server has read the preset by then. */
function slowRequest(method: string, pathName: string, body: unknown): { readonly release: () => void; readonly answer: Promise<{ status: number; body: any }> } {
  const { url, token } = lastServer!;
  const target = new URL(pathName, url);
  const text = JSON.stringify(body);
  let release = () => undefined as void;
  const answer = new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method, headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(text) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.flushHeaders();
    release = () => { req.end(text); };
  });
  return { release: () => release(), answer };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

describe("PATCH /studio/v1/presets/{presetId}", { timeout: 30_000 }, () => {
  it("a name-only patch renames the preset and makes no version", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", description: "first", config: { instructions: ADA } });
    const renamed = await patch(api, a.id, { name: "Ada 2" });
    expect([renamed.name, renamed.description, renamed.activeVersion, renamed.latestVersion, renamed.versions.length]).toEqual(["Ada 2", "first", 1, 1, 1]);
    expect((await api.preset(a.id)).name).toBe("Ada 2");
  });

  it("description null clears it and a string sets it", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", description: "first", config: { instructions: ADA } });
    expect((await patch(api, a.id, { description: null })).description).toBeNull();
    expect((await patch(api, a.id, { description: "d" })).description).toBe("d");
  });

  it("a metadata-only patch merges into the active version's metadata and keeps every other key", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA, metadata: { a: 1 } } });
    const updated = await patch(api, a.id, { metadata: { b: 2 } });
    expect([updated.activeVersion, updated.latestVersion]).toEqual([2, 2]);
    expect(updated.versions[1]!.config).toEqual({ instructions: ADA, metadata: { a: 1, b: 2 } });
    expect(updated.versions[0]!.config).toEqual({ instructions: ADA, metadata: { a: 1 } });
  });

  it("builds on the ACTIVE version after a rollback, not the latest", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    await api.createPresetVersion(a.id, { config: { instructions: "Persona: Bo." } });
    await api.createPresetVersion(a.id, { config: { instructions: "Persona: Cy." } });
    await api.activatePresetVersion(a.id, 1);
    const updated = await patch(api, a.id, { metadata: { z: 1 } });
    expect([updated.activeVersion, updated.latestVersion]).toEqual([4, 4]);
    expect(updated.versions[3]!.config).toEqual({ instructions: ADA, metadata: { z: 1 } });
  });

  it("a config key given replaces only that key", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA, metadata: { team: "care" } } });
    const updated = await patch(api, a.id, { config: { instructions: "Persona: New." }, note: "n" });
    expect(updated.versions[1]).toMatchObject({ version: 2, note: "n", config: { instructions: "Persona: New.", metadata: { team: "care" } } });
  });

  it("config.metadata replaces first, then metadata merges over it", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA, metadata: { old: 1 } } });
    const updated = await patch(api, a.id, { config: { metadata: { c: 1, d: 1 } }, metadata: { d: 2 } });
    expect(updated.versions[1]!.config.metadata).toEqual({ c: 1, d: 2 });
  });

  it("a patch that changes nothing is 200 with no new version, while POST versions still says nothing changed", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const same = await patch(api, a.id, { config: { instructions: ADA } });
    expect([same.activeVersion, same.latestVersion]).toEqual([1, 1]);
    const post = await refusal(api.createPresetVersion(a.id, { config: { instructions: ADA } }));
    expect([post.status, post.details?.path]).toEqual([422, "$.config"]);
  });

  it("an empty body, a note alone and a key it does not take are 400", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    for (const body of [{}, { note: "n" }]) {
      const error = await refusal(patch(api, a.id, body));
      expect([error.status, error.message]).toEqual([400, "an update needs at least one of name, description, config, metadata"]);
    }
    const extra = await refusal(patch(api, a.id, { graphId: "g" }));
    expect(extra.status).toBe(400);
    expect(extra.message).toContain("does not take");
  });

  it("an invalid merged config is 422 and nothing is written, not even the name", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const error = await refusal(patch(api, a.id, { name: "Renamed", config: { nodes: { support: { color: "red" } } } }));
    expect([error.status, error.code]).toEqual([422, "invalid_preset"]);
    expect(await api.preset(a.id)).toMatchObject({ name: "Ada", activeVersion: 1, latestVersion: 1 });
  });

  it("an unknown preset is 404 preset_not_found", async () => {
    const api = await serve();
    const error = await refusal(patch(api, "preset_missing", { name: "x" }));
    expect([error.status, error.code]).toEqual([404, "preset_not_found"]);
  });

  it("the client's updatePreset sends the patch", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    expect((await api.updatePreset(a.id, { name: "Via client" })).name).toBe("Via client");
  });

  it("overlapping patches both land: the second merges onto the first's result, not onto the version it started from", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA, metadata: { a: 1 } } });
    const first = slowRequest("PATCH", `/studio/v1/presets/${a.id}`, { metadata: { first: 1 } });
    const second = slowRequest("PATCH", `/studio/v1/presets/${a.id}`, { metadata: { second: 1 } });
    await settle();
    first.release();
    expect((await first.answer).status).toBe(200);
    second.release();
    expect((await second.answer).status).toBe(200);
    const stored = await api.preset(a.id);
    expect(stored.versions.at(-1)!.config.metadata).toEqual({ a: 1, first: 1, second: 1 });
  });

  it("a patch that overlaps a rollback builds on the version the rollback chose", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    await api.createPresetVersion(a.id, { config: { instructions: "Persona: Bo." } });
    const patching = slowRequest("PATCH", `/studio/v1/presets/${a.id}`, { metadata: { z: 1 } });
    await settle();
    await api.activatePresetVersion(a.id, 1);
    patching.release();
    expect((await patching.answer).status).toBe(200);
    const stored = await api.preset(a.id);
    expect(stored.versions.at(-1)!.config).toEqual({ instructions: ADA, metadata: { z: 1 } });
  });

  it("two overlapping new versions with the same config: the second says nothing changed", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const config = { instructions: "Persona: Bo." };
    const first = slowRequest("POST", `/studio/v1/presets/${a.id}/versions`, { config });
    const second = slowRequest("POST", `/studio/v1/presets/${a.id}/versions`, { config });
    await settle();
    first.release();
    expect((await first.answer).status).toBe(201);
    second.release();
    expect((await second.answer).status).toBe(422);
    expect((await api.preset(a.id)).latestVersion).toBe(2);
  });

  it("a patch that changes nothing leaves no receipt that says a setting was updated", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const count = async () => (await api.send<{ receipts: Array<{ summary: string }> }>("GET", "/studio/v1/receipts")).receipts.filter((r) => r.summary === "Updated a setting").length;
    expect(await count()).toBe(0);
    await patch(api, a.id, { name: "Ada" });
    expect(await count()).toBe(0);
    await patch(api, a.id, { name: "Ada 2" });
    expect(await count()).toBe(1);
  });

  it("wrong-typed fields are 400 and say which one", async () => {
    const api = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    for (const body of [{ name: null }, { name: 5 }, { description: 5 }, { metadata: null }, { metadata: [] }]) {
      const error = await refusal(patch(api, a.id, body));
      expect([JSON.stringify(body), error.status]).toEqual([JSON.stringify(body), 400]);
    }
    // A config that is not an object is refused the way create and versions refuse it: 422 invalid_preset.
    const config = await refusal(patch(api, a.id, { config: null }));
    expect([config.status, config.code]).toEqual([422, "invalid_preset"]);
    expect(await api.preset(a.id)).toMatchObject({ name: "Ada", latestVersion: 1 });
  });

  it("an unknown id with a bad body answers 404 first", async () => {
    const api = await serve();
    const error = await refusal(patch(api, "preset_missing", { name: 5 }));
    expect([error.status, error.code]).toEqual([404, "preset_not_found"]);
  });
});
