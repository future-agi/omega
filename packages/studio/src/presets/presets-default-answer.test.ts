// POST /studio/v1/entries/{entryId}/presets/default (no authorization functions, as under `omega dev`): the answer is the
// minimal {entryId, presetId, version}; an unknown preset and a preset of another entry are one byte-identical 404.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { studioAuthorization } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_presets_default_answer_token_0000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-default-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const post = async (path_: string, body: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}${path_}`, {
      method: "POST", headers: { authorization: studioAuthorization(TOKEN), "content-type": "application/json", ...extra }, body: JSON.stringify(body)
    });
    return { status: response.status, text: await response.text() };
  };
  return { post };
}

it("answers with the entry, the preset and its active version only", async () => {
  const { post } = await start();
  const made = await post("/studio/v1/entries/support/presets", { id: "mine", name: "Mine", config: { instructions: "Persona: Secret." } });
  expect(made.status).toBe(201);
  const set = await post("/studio/v1/entries/support/presets/default", { presetId: "mine" });
  expect([set.status, JSON.parse(set.text)]).toEqual([200, { entryId: "support", presetId: "mine", version: 1 }]);
  const cleared = await post("/studio/v1/entries/support/presets/default", { presetId: null });
  expect([cleared.status, JSON.parse(cleared.text)]).toEqual([200, { entryId: "support", presetId: null, version: null }]);
});

it("an unknown preset and a preset of another entry answer the same 404 bytes", async () => {
  const { post } = await start();
  await post("/studio/v1/entries/support/presets", { id: "mine", name: "Mine", config: {} });
  const unknown = await post("/studio/v1/entries/router/presets/default", { presetId: "nope" });
  const foreign = await post("/studio/v1/entries/router/presets/default", { presetId: "mine" });
  expect(unknown.status).toBe(404);
  expect(JSON.parse(unknown.text)).toEqual({ error: { code: "preset_not_found", message: expect.any(String) } });
  expect(foreign).toEqual(unknown);
});

it("a preset the front decided the caller may not read and update answers as an unknown id does, and the allowed decision sets it", async () => {
  const { post } = await start();
  await post("/studio/v1/entries/support/presets", { id: "mine", name: "Mine", config: {} });
  const unknown = await post("/studio/v1/entries/support/presets/default", { presetId: "nope" }, { "x-omega-preset-target": "1" });
  const refused = await post("/studio/v1/entries/support/presets/default", { presetId: "mine" }, { "x-omega-preset-target": "0" });
  expect(unknown.status).toBe(404);
  expect(refused).toEqual(unknown);
  const allowed = await post("/studio/v1/entries/support/presets/default", { presetId: "mine" }, { "x-omega-preset-target": "1" });
  expect([allowed.status, JSON.parse(allowed.text)]).toEqual([200, { entryId: "support", presetId: "mine", version: 1 }]);
});
