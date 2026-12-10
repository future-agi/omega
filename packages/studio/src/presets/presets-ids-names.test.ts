// LangGraph's assistants.create(assistant_id, if_exists) and assistants.update(graph_id, name, description, context,
// metadata) on Studio presets, over the real HTTP routes and the SQLite dev store: a caller-chosen preset id, and a next version that renames the preset, clears its description,
// moves it to another entry or sets its context, each recorded on the version so activation brings it back. A store
// written before versions kept these is opened as it is and reads null for each.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_presets_ids_names_token_000000000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Json = Record<string, any>;

async function serve(location?: string) {
  let file = location;
  if (file === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-ids-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    file = path.join(dir, "studio.sqlite");
  }
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: file });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  let open = true;
  const close = async () => { if (open) { open = false; await server.close(); store.close(); } };
  cleanups.push(close);
  const call = async (method: string, pathname: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, location: response.headers.get("location"), body: await response.json() as Json };
  };
  return {
    store, file, close, call,
    create: (entryId: string, body: unknown) => call("POST", `/studio/v1/entries/${entryId}/presets`, body),
    version: (presetId: string, body: unknown) => call("POST", `/studio/v1/presets/${encodeURIComponent(presetId)}/versions`, body),
    get: (presetId: string) => call("GET", `/studio/v1/presets/${encodeURIComponent(presetId)}`),
    catalog: (entryId: string) => call("GET", `/studio/v1/entries/${entryId}/presets`)
  };
}

const codeOf = (body: Json) => [body.error?.code, body.error?.details];

describe("a caller-chosen preset id and its versions (deterministic, real Studio server)", () => {
  it("creates a preset under the caller's id; its first version records the name, description and entry", async () => {
    const { create, get } = await serve();
    const made = await create("support", { id: "pro-support", name: "Pro", description: "For pro users", config: { context: { tier: "pro" } } });
    expect([made.status, made.location, made.body.id, made.body.entryId]).toEqual([201, "/studio/v1/presets/pro-support", "pro-support", "support"]);
    expect(made.body.versions).toEqual([expect.objectContaining({ version: 1, name: "Pro", description: "For pro users", entryId: "support", config: { context: { tier: "pro" } } })]);
    expect((await get("pro-support")).body).toEqual(made.body);
  });

  it("a deleted preset's id can be created again, as a new preset with one version", async () => {
    const { create, call, get } = await serve();
    await create("router", { id: "gone", name: "Gone", config: {} });
    expect((await call("DELETE", "/studio/v1/presets/gone")).status).toBe(200);
    const again = await create("router", { id: "gone", name: "Again", config: {} });
    expect([again.status, again.body.id, again.body.name, again.body.versions.length]).toEqual([201, "gone", "Again", 1]);
    expect((await get("gone")).body).toEqual(again.body);
  });
});

describe("a next version that renames, describes, moves or sets context (deterministic, real Studio server)", () => {
  it("a version with only a name keeps the latest config and renames the preset; search finds the new name", async () => {
    const { create, version, call } = await serve();
    await create("support", { id: "p", name: "Old", description: "Kept", config: { context: { tier: "free" }, metadata: { team: "a" } } });
    const renamed = await version("p", { name: "New name", note: "rename" });
    expect(renamed.status).toBe(201);
    expect([renamed.body.name, renamed.body.description, renamed.body.activeVersion, renamed.body.latestVersion]).toEqual(["New name", "Kept", 2, 2]);
    expect(renamed.body.versions[1]).toEqual(expect.objectContaining({
      version: 2, name: "New name", description: "Kept", entryId: "support", note: "rename", config: { context: { tier: "free" }, metadata: { team: "a" } }
    }));
    const found = await call("POST", "/studio/v1/presets/search", { name: "new NAME" });
    expect(found.body.presets.map((preset: Json) => preset.id)).toEqual(["p"]);
  });

  it("description null clears it; a description sets it", async () => {
    const { create, version } = await serve();
    await create("router", { id: "p", name: "P", description: "Before", config: {} });
    expect((await version("p", { description: null })).body.description).toBeNull();
    const described = await version("p", { description: "After" });
    expect([described.body.description, described.body.versions.map((item: Json) => item.description)]).toEqual(["After", ["Before", null, "After"]]);
  });

  it("context and metadata set the latest config's own, checked against the entry's context schema", async () => {
    const { create, version } = await serve();
    await create("support", { id: "p", name: "P", config: { context: { tier: "free" }, metadata: { team: "a" } } });
    const next = await version("p", { context: { tier: "pro", locale: "fr" } });
    expect([next.status, next.body.versions[1].config]).toEqual([201, { context: { tier: "pro", locale: "fr" }, metadata: { team: "a" } }]);
    const tagged = await version("p", { metadata: { team: "b" } });
    expect(tagged.body.versions[2].config).toEqual({ context: { tier: "pro", locale: "fr" }, metadata: { team: "b" } });
    const withConfig = await version("p", { config: { metadata: { team: "c" } }, context: { tier: "free" } });
    expect(withConfig.body.versions[3].config).toEqual({ metadata: { team: "c" }, context: { tier: "free" } });
    const bad = await version("p", { context: { tier: "gold" } });
    expect([bad.status, bad.body.error?.code]).toEqual([422, "invalid_context"]);
  });

  it("refuses a version that changes nothing with 422, whatever fields it repeats", async () => {
    const { create, version } = await serve();
    await create("router", { id: "p", name: "P", description: "D", config: { metadata: { a: 1 } } });
    for (const body of [{ name: "P" }, { description: "D" }, { entryId: "router" }, { metadata: { a: 1 } }, { config: { metadata: { a: 1 } }, name: "P" }]) {
      const same = await version("p", body);
      expect([same.status, same.body.error?.code], JSON.stringify(body)).toEqual([422, "invalid_preset"]);
    }
  });

  it("entryId moves the preset to that entry, checked against it; its old entry's default is cleared", async () => {
    const { create, version, catalog, store } = await serve();
    await create("router", { id: "p", name: "P", config: {}, default: true });
    expect(store.presets.defaultOf("router")).toBe("p");
    const moved = await version("p", { entryId: "nested", note: "move" });
    expect([moved.status, moved.body.entryId, moved.body.default, moved.body.versions[1].entryId]).toEqual([201, "nested", false, "nested"]);
    expect(store.presets.defaultOf("router")).toBeNull();
    expect((await catalog("router")).body.presets).toEqual([]);
    expect((await catalog("nested")).body.presets.map((preset: Json) => preset.id)).toEqual(["p"]);
  });

  it("an entryId the project lacks is 404 entry_not_found; a config the target refuses is 422; nothing is written", async () => {
    const { create, version, get } = await serve();
    const made = await create("support", { id: "p", name: "P", config: { context: { tier: "pro" } } });
    const missing = await version("p", { entryId: "no-such-entry" });
    expect([missing.status, ...codeOf(missing.body)]).toEqual([404, "entry_not_found", { entryId: "no-such-entry" }]);
    // router declares no context schema, so support's context does not fit there.
    const unfit = await version("p", { entryId: "router" });
    expect([unfit.status, unfit.body.error?.code]).toEqual([422, "invalid_context"]);
    expect((await get("p")).body).toEqual(made.body);
  });

  it("activating a version brings back the name, description and entry it recorded", async () => {
    const { create, version, call, store } = await serve();
    await create("router", { id: "p", name: "First", description: "One", config: {} });
    await version("p", { name: "Second", description: null, entryId: "nested" });
    const back = await call("POST", "/studio/v1/presets/p/activate", { version: 1 });
    expect([back.status, back.body.name, back.body.description, back.body.entryId, back.body.activeVersion]).toEqual([200, "First", "One", "router", 1]);
    expect(store.presets.list("router").map((preset) => preset.id)).toEqual(["p"]);
    const forward = await call("POST", "/studio/v1/presets/p/activate", { version: 2 });
    expect([forward.body.name, forward.body.description, forward.body.entryId]).toEqual(["Second", null, "nested"]);
  });
});

describe("a store written before versions kept a name, description or entry (deterministic)", () => {
  it("opens without a migration step; old versions read null and keep the preset as it is when activated", async () => {
    const first = await serve();
    const made = await first.create("router", { name: "Legacy", description: "Old", config: { metadata: { v: 1 } } });
    await first.version(made.body.id, { config: { metadata: { v: 2 } } });
    const file = first.file;
    await first.close();
    // Make the file what an older Studio wrote: no version name, description or entry columns, no deleted-id record.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file);
    for (const column of ["name", "description", "entry_id"]) db.exec(`ALTER TABLE studio_preset_versions DROP COLUMN ${column}`);
    db.exec("DROP TABLE IF EXISTS studio_deleted_preset_ids");
    db.close();
    const again = await serve(file);
    const old = await again.get(made.body.id);
    expect(old.status).toBe(200);
    expect(old.body.versions.map((item: Json) => [item.name, item.description, item.entryId])).toEqual([[null, null, null], [null, null, null]]);
    expect([old.body.name, old.body.description, old.body.entryId]).toEqual(["Legacy", "Old", "router"]);
    const renamed = await again.version(made.body.id, { name: "Renamed" });
    expect(renamed.body.versions[2]).toEqual(expect.objectContaining({ name: "Renamed", description: "Old", entryId: "router" }));
    const back = await again.call("POST", `/studio/v1/presets/${made.body.id}/activate`, { version: 1 });
    expect([back.body.name, back.body.description, back.body.entryId, back.body.activeVersion]).toEqual(["Renamed", "Old", "router", 1]);
  });
});
