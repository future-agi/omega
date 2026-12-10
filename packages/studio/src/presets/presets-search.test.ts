// Searching and counting run presets across entries (LangGraph POST /assistants/search and /assistants/count) over
// the real HTTP routes and Studio's SQLite dev store. Presets are written through the store with fixed timestamps
// so every sort is deterministic; the metadata filter reads the active version's `config.metadata`.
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
const TOKEN = "studio_presets_search_token_000000000000000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-search-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const create = (id: string, entryId: string, name: string, team: string, minute: number) => store.presets.create({
    id, entryId, name, description: null, config: { metadata: { team } }, note: null, makeDefault: false, at: at(minute)
  });
  create("p-a1", "router", "Alpha", "a", 1);
  create("p-a2", "router", "beta", "b", 2);
  create("p-s1", "support", "Alphabet", "a", 3);
  // v2 of p-a1 moves it to team b: the filter reads the active version only.
  store.presets.addVersion("p-a1", { metadata: { team: "b" } }, null, at(4));
  const send = async (pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> & { presets?: Array<{ id: string }> } };
  };
  const post = async (pathname: string, body: unknown) => {
    const { status, body: answer } = await send(pathname, body);
    return { status, body: answer };
  };
  const receipts = async () => {
    const response = await fetch(`${server.url}/studio/v1/receipts`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return ((await response.json()) as { receipts: unknown[] }).receipts.length;
  };
  return { store, send, receipts, search: (body: unknown) => post("/studio/v1/presets/search", body), count: (body: unknown) => post("/studio/v1/presets/count", body) };
}

const fieldOf = (body: Record<string, unknown>) => (body.error as { details?: { field?: string } } | undefined)?.details?.field;
const ids = (body: { presets?: Array<{ id: string }> }) => body.presets?.map((preset) => preset.id);

describe("searchPresets and countPresets (deterministic, real Studio server)", () => {
  it("searches across entries with entry, name and metadata filters; the view is listPresets' preset view", async () => {
    const { store, search } = await serve();
    const all = await search({});
    expect(all.status).toBe(200);
    expect([ids(all.body), all.body.total]).toEqual([["p-s1", "p-a2", "p-a1"], 3]);
    expect(all.body.presets?.find((preset) => preset.id === "p-a1")).toEqual(store.presets.get("p-a1"));
    expect(ids((await search({ entryId: "router" })).body)).toEqual(["p-a2", "p-a1"]);
    expect(ids((await search({ name: "ALPHA" })).body)).toEqual(["p-s1", "p-a1"]);
    expect(ids((await search({ metadata: { team: "b" } })).body)).toEqual(["p-a2", "p-a1"]);
    expect(ids((await search({ metadata: { team: "a" } })).body)).toEqual(["p-s1"]);
    expect(ids((await search({ entryId: "support", metadata: { team: "b" } })).body)).toEqual([]);
  });

  it("sorts by createdAt, updatedAt or name in either order, and pages with the full total", async () => {
    const { search } = await serve();
    expect(ids((await search({ sortBy: "name" })).body)).toEqual(["p-a1", "p-s1", "p-a2"]);
    expect(ids((await search({ sortBy: "name", sortOrder: "desc" })).body)).toEqual(["p-a2", "p-s1", "p-a1"]);
    expect(ids((await search({ sortBy: "updatedAt" })).body)).toEqual(["p-a1", "p-s1", "p-a2"]);
    expect(ids((await search({ sortBy: "createdAt", sortOrder: "asc" })).body)).toEqual(["p-a1", "p-a2", "p-s1"]);
    const page = await search({ sortBy: "createdAt", sortOrder: "asc", limit: 1, offset: 1 });
    expect([ids(page.body), page.body.total]).toEqual([["p-a2"], 3]);
    const past = await search({ offset: 10 });
    expect([ids(past.body), past.body.total]).toEqual([[], 3]);
  });

  it("counts with the same filters: the count equals the search total", async () => {
    const { search, count } = await serve();
    for (const filter of [{}, { entryId: "router" }, { name: "alpha" }, { metadata: { team: "b" } }, { name: "zzz" }]) {
      const counted = await count(filter);
      expect(counted).toEqual({ status: 200, body: { count: (await search(filter)).body.total } });
    }
  });

  it("refuses an invalid body with 400 and details.field", async () => {
    const { search, count } = await serve();
    const cases: Array<[unknown, string]> = [
      [{ limit: 0 }, "limit"], [{ limit: 101 }, "limit"], [{ limit: 1.5 }, "limit"], [{ offset: -1 }, "offset"],
      [{ sortBy: "id" }, "sortBy"], [{ sortOrder: "up" }, "sortOrder"], [{ sortOrder: null }, "sortOrder"], [{ metadata: "team" }, "metadata"],
      [{ name: 3 }, "name"], [{ entryId: "Not An Entry!" }, "entryId"], [{ nope: true }, "nope"]
    ];
    for (const [body, field] of cases) {
      const refused = await search(body);
      expect([refused.status, fieldOf(refused.body)], JSON.stringify(body)).toEqual([400, field]);
    }
    for (const [body, field] of [[{ limit: 5 }, "limit"], [{ sortBy: "name" }, "sortBy"]] as const) {
      const refused = await count(body);
      expect([refused.status, fieldOf(refused.body)]).toEqual([400, field]);
    }
    expect((await search([])).status).toBe(400);
  });

  it("is a read: a search or a count writes no receipt, and an Idempotency-Key never replays an old answer", async () => {
    const { store, send, receipts } = await serve();
    const before = await receipts();
    for (const pathname of ["/studio/v1/presets/search", "/studio/v1/presets/count"]) {
      const answer = await send(pathname, {}, { "idempotency-key": `key-${pathname}` });
      expect(answer.status).toBe(200);
      expect(answer.headers.get("studio-receipt-id")).toBeNull();
    }
    expect(await receipts()).toBe(before);
    store.presets.create({ id: "p-new", entryId: "router", name: "Gamma", description: null, config: {}, note: null, makeDefault: false, at: at(5) });
    const searched = await send("/studio/v1/presets/search", {}, { "idempotency-key": "key-/studio/v1/presets/search" });
    expect(searched.headers.get("idempotent-replayed")).toBeNull();
    expect(searched.body.total).toBe(4);
    const counted = await send("/studio/v1/presets/count", {}, { "idempotency-key": "key-/studio/v1/presets/count" });
    expect(counted.headers.get("idempotent-replayed")).toBeNull();
    expect(counted.body).toEqual({ count: 4 });
  });

  it("names the body as the field when a search or count body is JSON but not an object", async () => {
    const { search, count } = await serve();
    for (const body of [null, [], "text", 3]) {
      for (const answer of [await search(body), await count(body)]) {
        expect([answer.status, fieldOf(answer.body)], JSON.stringify(body)).toEqual([400, "body"]);
      }
    }
  });
});
