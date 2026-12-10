// listThreads `ids` filter and `select` projection (LangGraph POST /threads/search `ids` + `select`) on a real server.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { withStudioToken } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;

async function fixture() {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "ids-select-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const seeds = [["a", { team: "red" }], ["b", { team: "blue" }], ["c", { team: "red" }], ["d", { team: "red" }]] as const;
  seeds.forEach(([id, metadata], index) =>
    store.threads.create({ id, entryId: null, name: `thread ${id}`, metadata, createdAt: at(index), updatedAt: at(index) }));
  const server = await startStudioServer({ devStore: store, project: { root: dir, name: "ids-select", source: "manifest", entries: [], secretValues: [] } });
  cleanups.push(() => server.close());
  const list = async (query: string) => {
    const response = await fetch(`${server.url}/studio/v1/threads?${query}`, withStudioToken(server.token, {}));
    return { status: response.status, body: await response.json() as { threads: Array<Record<string, unknown>>; total: number; nextOffset: number | null; error?: { code: string; details?: Record<string, unknown> } } };
  };
  const count = async (body: unknown) => {
    const response = await fetch(`${server.url}/studio/v1/threads/count`, withStudioToken(server.token, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    }));
    return { status: response.status, body: await response.json() as { count?: number; error?: { code: string; details?: Record<string, unknown> } } };
  };
  return { list, count };
}

const idsOf = (threads: ReadonlyArray<Record<string, unknown>>) => threads.map(thread => thread.id);

it("ids limits the list to those threads, with total and paging over the subset", async () => {
  const { list } = await fixture();
  const subset = await list("ids=a,c,b&sort=createdAt&order=asc");
  expect(subset.status).toBe(200);
  expect(idsOf(subset.body.threads)).toEqual(["a", "b", "c"]);
  expect(subset.body.total).toBe(3);
  const page = await list("ids=a,c,b&sort=createdAt&order=asc&limit=2");
  expect(idsOf(page.body.threads)).toEqual(["a", "b"]);
  expect(page.body).toMatchObject({ total: 3, nextOffset: 2 });
  // Repeated parameters and duplicates name the same set.
  expect(idsOf((await list("ids=a&ids=c,a&sort=createdAt&order=asc")).body.threads)).toEqual(["a", "c"]);
});

it("ids intersects every other filter and an unknown id is simply absent", async () => {
  const { list } = await fixture();
  const red = await list(`ids=a,b,d&metadata=${encodeURIComponent(JSON.stringify({ team: "red" }))}&sort=createdAt&order=asc`);
  expect(idsOf(red.body.threads)).toEqual(["a", "d"]);
  expect(red.body.total).toBe(2);
  const unknown = await list("ids=a,no-such-thread");
  expect(unknown.status).toBe(200);
  expect(idsOf(unknown.body.threads)).toEqual(["a"]);
  expect(unknown.body.total).toBe(1);
  expect(await list("ids=no-such-thread")).toEqual({ status: 200, body: { threads: [], total: 0, nextOffset: null } });
});

it("select returns only the named top-level fields, always with id; paging is unchanged", async () => {
  const { list } = await fixture();
  const projected = await list("select=name,metadata&sort=createdAt&order=asc&limit=2");
  expect(projected.status).toBe(200);
  expect(projected.body).toEqual({
    threads: [{ id: "a", name: "thread a", metadata: { team: "red" } }, { id: "b", name: "thread b", metadata: { team: "blue" } }],
    total: 4, nextOffset: 2
  });
  const status = await list("ids=c&select=id,status,runCount");
  expect(status.body.threads).toEqual([{ id: "c", status: "idle", runCount: 0 }]);
  // Without select every field is returned, as before.
  const full = await list("ids=c");
  expect(Object.keys(full.body.threads[0]!).sort()).toEqual(
    ["createdAt", "entryId", "id", "lastRunId", "lastRunStatus", "metadata", "model", "name", "runCount", "runs", "status", "updatedAt"]);
});

it("refuses invalid ids and select with 400 naming the field", async () => {
  const { list } = await fixture();
  const tooMany = Array.from({ length: 101 }, (_, index) => `t${index}`).join(",");
  for (const [query, field] of [
    ["ids=", "ids"], ["ids=a,,b", "ids"], ["ids=.bad", "ids"], [`ids=${tooMany}`, "ids"], [`ids=${"x".repeat(129)}`, "ids"],
    ["select=", "select"], ["select=name,bogus", "select"], ["select=name,", "select"], ["select=__proto__", "select"]
  ] as const) {
    const refused = await list(query);
    expect(refused.status, query).toBe(400);
    expect(refused.body.error, query).toMatchObject({ code: "invalid_request", details: { field } });
  }
  // 100 distinct ids is the limit, not an error.
  expect((await list(`ids=${Array.from({ length: 100 }, (_, index) => `t${index}`).join(",")}`)).status).toBe(200);
});

it("countThreads takes the same ids (a JSON list) and counts exactly the list's total; select stays list-only", async () => {
  const { list, count } = await fixture();
  const red = { team: "red" };
  for (const [body, query] of [
    [{ ids: ["a", "c", "b"] }, "ids=a,c,b"],
    [{ ids: ["a", "b", "d"], metadata: red }, `ids=a,b,d&metadata=${encodeURIComponent(JSON.stringify(red))}`],
    [{ ids: ["a", "no-such-thread", "a"] }, "ids=a,no-such-thread,a"],
    [{ ids: ["no-such-thread"] }, "ids=no-such-thread"]
  ] as const) {
    const counted = await count(body);
    expect(counted.status, query).toBe(200);
    expect(counted.body.count, query).toBe((await list(query)).body.total);
  }
  expect((await count({ ids: ["a", "c", "b"] })).body.count).toBe(3);
  const tooMany = Array.from({ length: 101 }, (_, index) => `t${index}`);
  for (const ids of [[], [""], [".bad"], ["a,b"], [1], "a", tooMany, ["x".repeat(129)]]) {
    const refused = await count({ ids });
    expect(refused.status, JSON.stringify(ids)).toBe(400);
    expect(refused.body.error, JSON.stringify(ids)).toMatchObject({ code: "invalid_request", details: { field: "ids" } });
  }
  expect((await count({ ids: Array.from({ length: 100 }, (_, index) => `t${index}`) })).body).toEqual({ count: 0 });
  // Duplicates count once against the limit, exactly as in a list.
  expect((await count({ ids: Array.from({ length: 101 }, () => "a") })).body).toEqual({ count: 1 });
  expect((await list(Array.from({ length: 101 }, () => "ids=a").join("&"))).body.total).toBe(1);
  const select = await count({ select: ["name"] });
  expect(select.status).toBe(400);
  expect(select.body.error).toMatchObject({ code: "invalid_request", details: { field: "select" } });
});
