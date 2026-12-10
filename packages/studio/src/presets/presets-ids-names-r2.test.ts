// Preset moves: a run that used a preset since moved to another entry is refused by name, on "Run again" and on a
// new run. Real HTTP routes and the SQLite dev
// store; deterministic function models, no provider, no external service.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_presets_ids_names_r2_token_000000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Json = Record<string, any>;

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-ids-r2-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const call = async (method: string, pathname: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, text: await response.clone().text(), body: await response.json() as Json };
  };
  return {
    store, call, api: new StudioClient({ baseUrl: server.url, token: TOKEN }),
    create: (entryId: string, body: unknown) => call("POST", `/studio/v1/entries/${entryId}/presets`, body),
    version: (presetId: string, body: unknown) => call("POST", `/studio/v1/presets/${encodeURIComponent(presetId)}/versions`, body)
  };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("preset moves (deterministic, real Studio server)", () => {
  it("Run again of a run whose preset moved to another entry is refused by name: 409 preset_moved", async () => {
    const { api, version } = await serve();
    const preset = await api.createPreset("support", { name: "Portable", config: {} });
    const first = await api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "hi", preset: { id: preset.id } });
    expect(first.status).toBe("succeeded");
    expect((await version(preset.id, { entryId: "router" })).status).toBe(201);
    const again = await refusal(api.rerun(first.id));
    expect([again.status, again.code]).toEqual([409, "preset_moved"]);
    expect(again.message).toContain("moved");
    expect(again.details).toMatchObject({ presetId: preset.id, entryId: "router", requestedEntryId: "support" });
    // A new run on the old entry naming the preset gets the same answer.
    const fresh = await refusal(api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "hi", preset: { id: preset.id } }));
    expect([fresh.status, fresh.code]).toEqual([409, "preset_moved"]);
  }, 60_000);

  it("a preset of another entry that was not moved from it keeps the 400 it had", async () => {
    const { api } = await serve();
    const preset = await api.createPreset("router", { name: "Router only", config: {} });
    const refused = await refusal(api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "hi", preset: { id: preset.id } }));
    expect([refused.status, refused.code]).toEqual([400, "invalid_request"]);
  }, 60_000);
});
