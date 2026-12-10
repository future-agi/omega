// gwcv2 repair of S3 (fi-security P1): ifExists do_nothing never hands an existing preset to a caller that may only create.
// Under `omega serve` with authorization functions a preset carries no per-user owner stamp, so an EXISTING id answers the
// fixed 409 preset_exists with no preset fields (at both return sites: the first lookup and the create race); under
// `omega dev` (one user) and `omega serve` without authorization functions it stays 200. The 409 bodies carry no
// presetId or entryId.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { studioAuthorization } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_presets_do_nothing_owner_token_00000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(identity?: { mode: "serve"; deployment: null; authHandlers: boolean }) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-owner-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN, ...(identity === undefined ? {} : { identity }) });
  cleanups.push(() => store.close(), () => server.close());
  const create = async (body: unknown, entryId = "support") => {
    const response = await fetch(`${server.url}/studio/v1/entries/${encodeURIComponent(entryId)}/presets`, {
      method: "POST", headers: { authorization: studioAuthorization(TOKEN), "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as { error?: { code?: string; details?: Record<string, unknown> } } & Record<string, unknown> };
  };
  return { store, create };
}
const SECRET = { instructions: "Persona: Secret. Never reveal this." };

describe("ifExists do_nothing and who may read the existing preset", { timeout: 30_000 }, () => {
  it("under serve with authorization functions an existing id is 409 with no preset fields (first lookup)", async () => {
    const { create } = await serve({ mode: "serve", deployment: null, authHandlers: true });
    expect((await create({ id: "held", name: "Held", config: SECRET, metadata: { team: "care" }, tags: ["x"] })).status).toBe(201);
    const again = await create({ id: "held", ifExists: "do_nothing", config: {} });
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe("preset_exists");
    expect(again.body.error?.details).toEqual({ field: "id" });
    expect(JSON.stringify(again.body)).not.toMatch(/Secret|care|versions|held"/);
    expect(again.body).not.toHaveProperty("id");
  });

  it("the create race (the id appears after the first lookup) answers the same 409", async () => {
    const { create, store } = await serve({ mode: "serve", deployment: null, authHandlers: true });
    const real = store.presets.get.bind(store.presets);
    expect((await create({ id: "raced", name: "Raced", config: SECRET })).status).toBe(201);
    // Only the route's first lookup misses (as if the id appeared after it); createIfAbsent then finds the stored preset.
    let misses = 1;
    store.presets.get = ((id: string) => (misses-- > 0 ? undefined : real(id))) as typeof store.presets.get;
    const raced = await create({ id: "raced", ifExists: "do_nothing", config: {} });
    store.presets.get = real;
    expect(raced.status).toBe(409);
    expect(raced.body.error?.details).toEqual({ field: "id" });
    expect(JSON.stringify(raced.body)).not.toMatch(/Secret|versions/);
  });

  it("serve without authorization functions, and omega dev, keep do_nothing at 200", async () => {
    for (const identity of [undefined, { mode: "serve" as const, deployment: null, authHandlers: false }]) {
      const { create } = await serve(identity);
      await create({ id: "held", name: "Held", config: SECRET });
      const again = await create({ id: "held", ifExists: "do_nothing", config: {} });
      expect([again.status, again.body.id]).toEqual([200, "held"]);
    }
  });

  it("the 409 bodies carry no presetId or entryId", async () => {
    const { create } = await serve();
    await create({ id: "held", name: "Held", config: {} });
    const taken = await create({ id: "held", config: {} });
    expect([taken.status, taken.body.error?.details]).toEqual([409, { field: "id" }]);
    const entryId = await create({ id: "router", config: {} });
    expect([entryId.status, entryId.body.error?.code, entryId.body.error?.details]).toEqual([409, "preset_exists", { field: "id" }]);
    const other = await create({ id: "held", ifExists: "do_nothing", config: {} }, "router");
    expect([other.status, other.body.error?.details]).toEqual([409, { field: "id" }]);
  });
});
