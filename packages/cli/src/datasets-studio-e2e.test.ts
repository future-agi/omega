import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer, StudioDevStore } from "@omega/studio";
import { datasetsCommand } from "./datasets-command.js";
import { ownField } from "./own-fields.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function studio(wrongToken = false) {
  const dir = await mkdtemp(join(tmpdir(), "omega-datasets-e2e-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const token = randomBytes(32).toString("base64url"), clientToken = wrongToken ? randomBytes(32).toString("base64url") : token;
  const store = await StudioDevStore.open({ location: join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token, devStore: store,
    project: { name: "datasets-e2e", root: dir, source: "manifest", secretValues: [], entries: [] } });
  cleanups.push(async () => { await server.close(); await store.close(); });
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, `${clientToken}\n`, { mode: 0o600 });
  const run = async (...args: string[]) => {
    let text = "";
    const code = await datasetsCommand([...args, "--server", server.url, "--token-file", tokenFile], { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  const seed = async (input: unknown, output: unknown) => {
    const response = await fetch(new URL("/studio/v1/datasets/Sample_1/rows", server.url), {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ input, output }), redirect: "manual", signal: AbortSignal.timeout(5000)
    });
    expect(response.status).toBe(201);
    const result: unknown = await response.json();
    return result !== null && typeof result === "object" && !Array.isArray(result) ? ownField(result, "row") : undefined;
  };
  return { run, seed, dir, token, clientToken };
}

describe("omega datasets against real Studio routes", () => {
  it("lists, gets, exports and deletes a dataset including row provenance", async () => {
    const s = await studio();
    const first = await s.seed({ question: "hello" }, { answer: "world" });
    const second = await s.seed("second\ninput", null);
    const listed = await s.run("list", "--json");
    expect(listed.code).toBe(0); expect(JSON.parse(listed.text)).toMatchObject({ protocol: "studio-datasets/1", datasets: [{ name: "Sample_1", rows: 2, entries: [] }] });
    const got = await s.run("get", "Sample_1", "--json");
    expect(got.code).toBe(0); expect(JSON.parse(got.text)).toMatchObject({ name: "Sample_1", rows: [first, second] });
    const human = await s.run("get", "Sample_1"); expect(human.code).toBe(0); expect(human.text).toContain("Sample_1: 2 rows");
    const expected = `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`;
    expect(await s.run("export", "Sample_1")).toEqual({ code: 2, text: "error: invalid_request: datasets export needs --out <new file>.\n" });
    const out = join(s.dir, "export.jsonl");
    expect(await s.run("export", "Sample_1", "--out", out)).toEqual({ code: 0, text: "Exported 2 rows.\n" });
    expect(await readFile(out, "utf8")).toBe(expected); expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await s.run("export", "Sample_1", "--out", out)).code).toBe(2);
    expect((await s.run("delete", "Sample_1")).code).toBe(2);
    expect((await s.run("get", "Sample_1")).code).toBe(0);
    expect(await s.run("delete", "Sample_1", "--yes")).toEqual({ code: 0, text: "Deleted Sample_1 (2 rows).\n" });
    const missing = await s.run("get", "Sample_1"); expect(missing.code).toBe(1); expect(missing.text).toContain("dataset_not_found");
    expect(await s.run("list")).toEqual({ code: 0, text: "(no datasets)\n" });
  });
  it("adds, updates and removes rows through the real row routes, and replays a keyed add once", async () => {
    const s = await studio();
    const addedRow = await s.run("rows", "add", "Sample_1", "--input", '{"question":"hello"}', "--expected", '"world"', "--json");
    expect(addedRow.code).toBe(0);
    const answer: unknown = JSON.parse(addedRow.text);
    expect(answer).toMatchObject({ protocol: "studio-datasets/1", dataset: "Sample_1", rows: 1, row: { input: { question: "hello" }, output: "world", source: null } });
    const id = String(ownField(ownField(answer as object, "row") as object, "id"));
    expect(await s.run("rows", "update", "Sample_1", id, "--expected", "null")).toEqual({ code: 0, text: `Updated row ${id} in Sample_1 (1 rows).\n` });
    const got = await s.run("get", "Sample_1", "--json");
    expect(JSON.parse(got.text)).toMatchObject({ rows: [{ id, input: { question: "hello" }, output: null }] });
    for (let i = 0; i < 2; i++) expect((await s.run("rows", "add", "Sample_1", "--input", "2", "--idempotency-key", "fixture-e2e-row-key")).code).toBe(0);
    expect(JSON.parse((await s.run("get", "Sample_1", "--json")).text)).toMatchObject({ rows: [{ id }, { input: 2 }] });
    expect((await s.run("rows", "rm", "Sample_1", id)).code).toBe(2);
    expect(await s.run("rows", "rm", "Sample_1", id, "--yes")).toEqual({ code: 0, text: `Removed row ${id} from Sample_1 (1 rows left).\n` });
    const again = await s.run("rows", "rm", "Sample_1", id, "--yes");
    expect(again.code).toBe(1); expect(again.text).toContain("dataset_not_found (HTTP 404)");
    const run = await s.run("rows", "add-run", "Sample_1", "run-fixture-absent", "--node", "input", "--dry-run");
    expect(run.code).toBe(1); expect(run.text).toContain("not_found (HTTP 404)");
  });
  it("reports missing datasets for get/export/delete", async () => {
    const s = await studio();
    for (const args of [["get", "absent"], ["export", "absent", "--out", join(s.dir, "absent.jsonl")], ["delete", "absent", "--yes"]]) {
      const result = await s.run(...args); expect(result.code).toBe(1); expect(result.text).toContain("dataset_not_found");
    }
  });
  it("rejects wrong authentication without printing either token", async () => {
    const s = await studio(true); await s.seed("input", "output");
    for (const args of [["list"], ["get", "Sample_1"], ["export", "Sample_1", "--out", join(s.dir, "denied.jsonl")], ["delete", "Sample_1", "--yes"]]) {
      const result = await s.run(...args); expect(result.code).toBe(1);
      expect(result.text).not.toContain(s.token); expect(result.text).not.toContain(s.clientToken);
    }
  });
});
