// Studio's side of omega serve's preset move decision, with the front's trusted header sent by hand (in serve mode only
// the front reaches this listener): a move is applied only to the entry the front decided (`x-omega-preset-move`),
// checked against the preset as it is when Studio answers. Real routes, SQLite.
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
const TOKEN = "studio_presets_serve_decisions_token_000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-serve-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN, identity: { mode: "serve", deployment: null, authHandlers: false } });
  cleanups.push(() => store.close(), () => server.close());
  const call = async (method: string, pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { store, call };
}

describe("preset move decision from the serve front (deterministic, real Studio server in serve mode)", () => {
  it("applies a move only to the entry the front decided, checked against the preset as it is now", async () => {
    const { call } = await serve();
    expect((await call("POST", "/studio/v1/entries/support/presets", { id: "m", name: "M", config: {} })).status).toBe(201);
    // Decided for no move (the preset was on its entry then): a move here is refused, nothing written.
    const undecided = await call("POST", "/studio/v1/presets/m/versions", { entryId: "router" }, { "x-omega-preset-move": "" });
    expect([undecided.status, undecided.body.error.code, undecided.body.error.details]).toEqual([409, "preset_moved",
      { presetId: "m", entryId: "support", requestedEntryId: "router" }]);
    // Decided for another entry than the one it would end on.
    expect((await call("POST", "/studio/v1/presets/m/versions", { entryId: "router" }, { "x-omega-preset-move": "nested" })).status).toBe(409);
    // A version that stays on the entry needs no decision; the decided move goes through.
    expect((await call("POST", "/studio/v1/presets/m/versions", { name: "M2" }, { "x-omega-preset-move": "" })).status).toBe(201);
    expect((await call("POST", "/studio/v1/presets/m/versions", { entryId: "router" }, { "x-omega-preset-move": "router" })).status).toBe(201);
    // Activating v1 (recorded on support) moves it back: decided for no move, refused; decided for support, applied.
    const back = await call("POST", "/studio/v1/presets/m/activate", { version: 1 }, { "x-omega-preset-move": "" });
    expect([back.status, back.body.error.code]).toEqual([409, "preset_moved"]);
    const decided = await call("POST", "/studio/v1/presets/m/activate", { version: 1 }, { "x-omega-preset-move": "support" });
    expect([decided.status, decided.body.entryId]).toEqual([200, "support"]);
  });
});
