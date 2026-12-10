import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { datasetsCommand, DATASETS_COMMAND_USAGE } from "./datasets-command.js";
import { ownField } from "./own-fields.js";

// Keep real filesystem I/O while permitting deterministic publication-race hooks.
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
}));

const protocol = "studio-datasets/1", name = "Sample_1";
const row = { id: "row-1", input: { question: "hello\nworld" }, output: "answer", source: null, createdAt: null };
const dataset = { protocol, name, location: null, rows: [row] };
const listing = { protocol, location: null, datasets: [{ name, rows: 1, updatedAt: null, entries: [] }] };
interface Reply { status?: number; body?: unknown; raw?: string; location?: string; stall?: boolean }
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture(reply?: Reply) {
  const dir = await mkdtemp(join(tmpdir(), "omega-datasets-")); directories.push(dir);
  const token = randomBytes(32).toString("base64url"), tokenFile = join(dir, "token");
  await writeFile(tokenFile, ` ${token}\n`, { mode: 0o600 });
  const seen: { method: string; url: string; authorization: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const method = ownField(req, "method") ?? "", url = ownField(req, "url") ?? "";
    seen.push({ method, url, authorization: ownField(req.headers, "authorization") });
    if (reply && ownField(reply, "stall")) return;
    const body = reply && Object.hasOwn(reply, "body") ? ownField(reply, "body")
      : method === "DELETE" ? { protocol, dataset: name, rows: 1 } : url.endsWith("/datasets") ? listing : dataset;
    const location = reply ? ownField(reply, "location") : undefined;
    res.writeHead((reply ? ownField(reply, "status") : undefined) ?? 200, { "content-type": "application/json", ...(location ? { location } : {}) });
    res.end((reply ? ownField(reply, "raw") : undefined) ?? JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const invoke = async (args: readonly string[]) => {
    let text = "";
    const code = await datasetsCommand(args, { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  const run = (...args: string[]) => invoke([...args, "--server", url, "--token-file", tokenFile]);
  return { dir, token, tokenFile, seen, url, invoke, run };
}

describe("omega datasets", () => {
  it("prints usage without configuration or HTTP", async () => {
    const f = await fixture(), fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const args of [[], ["help"], ["--help"], ["get", "--help"], ["-h"]]) {
      const result = await f.invoke(args);
      expect(result.code).toBe(0); expect(result.text).toContain(DATASETS_COMMAND_USAGE[0]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("lists summaries and preserves the complete JSON response", async () => {
    const f = await fixture();
    expect(await f.run("list")).toEqual({ code: 0, text: "Sample_1  1 rows  updated unknown\n" });
    const result = await f.run("list", "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual(listing);
    expect(result.text.split("\n")).toHaveLength(2);
    expect(f.seen[0]).toEqual({ method: "GET", url: "/studio/v1/datasets", authorization: `Bearer ${f.token}` });
  });
  it("lists the collection even when Array.prototype has an inherited first element", async () => {
    const f = await fixture(), response = new Response(JSON.stringify(listing));
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const previous = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    let actual: Awaited<ReturnType<typeof f.run>>;
    try {
      Object.defineProperty(Array.prototype, "0", { value: "inherited-dataset", writable: true, configurable: true });
      actual = await f.run("list", "--json");
    } finally {
      if (previous) Object.defineProperty(Array.prototype, "0", previous);
      else Reflect.deleteProperty(Array.prototype, "0");
    }
    expect(actual.code).toBe(0); expect(JSON.parse(actual.text)).toEqual(listing);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(`${f.url}/studio/v1/datasets`);
  });
  it("gets a summary and bounded rows or the complete JSON response", async () => {
    const f = await fixture();
    const human = await f.run("get", name);
    expect(human.code).toBe(0); expect(human.text).toContain("Sample_1: 1 rows"); expect(human.text).toContain("row-1");
    const result = await f.run("get", name, "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual(dataset);
    expect(f.seen[0]?.url).toBe("/studio/v1/datasets/Sample_1");
  });
  it("bounds human rows and line width without truncating JSON", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ ...row, id: `row-${i}`, output: "x".repeat(2000) }));
    const f = await fixture({ body: { ...dataset, rows } }), result = await f.run("get", name);
    expect(result.code).toBe(0); expect(result.text).toContain("10 more rows; use --json or export");
    expect(result.text.split("\n").length).toBeLessThanOrEqual(53);
    expect(result.text.split("\n").every((line) => [...line].length <= 320)).toBe(true);
    expect(JSON.parse((await f.run("get", name, "--json")).text)).toEqual({ ...dataset, rows });
  });
  it("requires --out before any request and documents the mandatory destination", async () => {
    const f = await fixture(), fetcher = vi.spyOn(globalThis, "fetch");
    expect(await f.run("export", name)).toEqual({ code: 2, text: "error: invalid_request: datasets export needs --out <new file>.\n" });
    expect(fetcher).not.toHaveBeenCalled(); expect(f.seen).toEqual([]);
    expect(DATASETS_COMMAND_USAGE[2]).toBe("omega datasets export <name> --out <new file> [--format jsonl|csv|langsmith] [--server <url> --token-file <path>] [--timeout <s>]");
  });
  it("exports complete rows as JSONL only to a new private file", async () => {
    const f = await fixture(), out = join(f.dir, "rows.jsonl");
    const text = `${JSON.stringify(row)}\n`;
    expect(await f.run("export", name, "--out", out)).toEqual({ code: 0, text: "Exported 1 rows.\n" });
    expect(await readFile(out, "utf8")).toBe(text); expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await readdir(f.dir)).sort()).toEqual(["rows.jsonl", "token"]);
  });
  it("exports --format jsonl byte-for-byte like the default", async () => {
    const f = await fixture(), plain = join(f.dir, "plain.jsonl"), explicit = join(f.dir, "explicit.jsonl");
    expect((await f.run("export", name, "--out", plain)).code).toBe(0);
    expect(await f.run("export", name, "--out", explicit, "--format", "jsonl")).toEqual({ code: 0, text: "Exported 1 rows.\n" });
    expect(await readFile(explicit, "utf8")).toBe(`${JSON.stringify(row)}\n`);
    expect(await readFile(explicit, "utf8")).toBe(await readFile(plain, "utf8"));
  });
  it("exports --format csv to a new private file", async () => {
    const f = await fixture(), out = join(f.dir, "rows.csv");
    expect(await f.run("export", name, "--out", out, "--format", "csv")).toEqual({ code: 0, text: "Exported 1 rows.\n" });
    expect(await readFile(out, "utf8")).toBe('id,input.question,expected\r\nrow-1,"hello\nworld","""answer"""\r\n');
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await readdir(f.dir)).sort()).toEqual(["rows.csv", "token"]);
  });
  it.each(["xml", "CSV", "", "jsonl,csv"])("rejects --format %j with exit 2 and no HTTP", async (format) => {
    const f = await fixture(), out = join(f.dir, "bad.out");
    const result = await f.run("export", name, "--out", out, "--format", format);
    expect(result.code).toBe(2); expect(result.text).toContain("error: invalid_request:");
    expect(f.seen).toEqual([]); expect(await readdir(f.dir)).toEqual(["token"]);
  });
  it("rejects a repeated --format and --format on other actions", async () => {
    const f = await fixture(), out = join(f.dir, "x.csv");
    expect((await f.run("export", name, "--out", out, "--format", "csv", "--format", "csv")).code).toBe(2);
    expect((await f.run("get", name, "--format", "csv")).code).toBe(2);
    expect(f.seen).toEqual([]);
  });
  it("refuses an existing --out file for csv without HTTP", async () => {
    const f = await fixture(), out = join(f.dir, "existing.csv"); await writeFile(out, "keep");
    expect((await f.run("export", name, "--out", out, "--format", "csv")).code).toBe(2);
    expect(f.seen).toEqual([]); expect(await readFile(out, "utf8")).toBe("keep");
  });
  it("redacts the session token from CSV exports", async () => {
    const f = await fixture(), reflected = { ...dataset, rows: [{ ...row, input: { [f.token]: f.token }, output: { note: f.token } }] };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(reflected)));
    const out = join(f.dir, "redacted.csv");
    expect((await f.run("export", name, "--out", out, "--format", "csv")).code).toBe(0);
    const text = await readFile(out, "utf8"); expect(text).not.toContain(f.token); expect(text).toContain("[redacted]");
  });
  it("refuses a CSV export over 1000 columns with exit 2 before writing, and JSONL still exports it", async () => {
    const wide = { ...row, input: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, i])), output: null };
    const f = await fixture({ body: { ...dataset, rows: [wide] } }), out = join(f.dir, "wide.csv");
    expect(await f.run("export", name, "--out", out, "--format", "csv")).toEqual({ code: 2,
      text: "error: invalid_request: This dataset has 1002 columns; CSV export stops at 1000. Use --format jsonl.\n" });
    expect(await readdir(f.dir)).toEqual(["token"]);
    const jsonl = join(f.dir, "wide.jsonl");
    expect(await f.run("export", name, "--out", jsonl)).toEqual({ code: 0, text: "Exported 1 rows.\n" });
  });
  it("documents --format and the CSV layout in usage and help", async () => {
    expect(DATASETS_COMMAND_USAGE[2]).toContain("[--format jsonl|csv|langsmith]");
    const f = await fixture(), help = await f.invoke(["--help"]);
    expect(help.code).toBe(0);
    expect(help.text).toContain("with --format csv as CSV (id, input.<key> and expected.<key> columns, at most 1000; a cell starting with = + - @ tab or CR gets a leading ', so -5 is written as '-5). CSV is for spreadsheets; re-import with JSONL. With --format langsmith each row is a {inputs, outputs, split, metadata} line that LangSmith's client.create_examples uploads as-is. Inputs and outputs are each decided per file: the stored objects are written unchanged when every row's value is an object, not all with one and the same key, and for outputs none is {}; otherwise every row is wrapped as {input: value} or {output: value}, and no expected output is null. datasets import --format langsmith reads each row's input, expected output and split back as stored (with --keep-input-object a wrapped input stays {input: value}; the row id, source and createdAt in metadata.omega are not carried); the split is written as stored, and LangSmith treats base as its default split, so the import maps it to no split.\n");
  });
  it("handles empty datasets and lists", async () => {
    const empty = await fixture({ body: { ...dataset, rows: [] } });
    const out = join(empty.dir, "empty.jsonl");
    expect(await empty.run("export", name, "--out", out)).toEqual({ code: 0, text: "Exported 0 rows.\n" });
    expect(await readFile(out, "utf8")).toBe("");
    const list = await fixture({ body: { ...listing, datasets: [] } });
    expect(await list.run("list")).toEqual({ code: 0, text: "(no datasets)\n" });
  });
  it.each(["file", "directory", "symlink"])("refuses an existing %s without HTTP", async (kind) => {
    const f = await fixture(), out = join(f.dir, "existing");
    if (kind === "file") await writeFile(out, "keep");
    else if (kind === "directory") await mkdir(out);
    else await symlink(join(f.dir, "absent"), out);
    expect((await f.run("export", name, "--out", out)).code).toBe(2); expect(f.seen).toEqual([]);
    if (kind === "file") expect(await readFile(out, "utf8")).toBe("keep");
  });
  it("refuses a destination created while fetching and removes its temp file", async () => {
    const f = await fixture(), out = join(f.dir, "raced.jsonl");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await writeFile(out, "other writer"); return new Response(JSON.stringify(dataset));
    });
    expect((await f.run("export", name, "--out", out)).code).toBe(2);
    expect(await readFile(out, "utf8")).toBe("other writer");
    expect((await readdir(f.dir)).sort()).toEqual(["raced.jsonl", "token"]);
  });
  it.each([false, true])("preserves a competing file at publication, including failure cleanup (rename failure: %s)", async (failRename) => {
    const f = await fixture(), out = join(f.dir, "raced.jsonl");
    const realLink = fs.link, realRename = fs.rename;
    const compete = async () => {
      // The old implementation has reserved this path; replace that reservation.
      await rm(out, { force: true });
      await writeFile(out, "other writer", { flag: "wx" });
    };
    vi.spyOn(fs, "link").mockImplementation(async (source, destination) => {
      await compete();
      return realLink(source, destination);
    });
    vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      await compete();
      if (failRename) throw Object.assign(new Error("publication failed"), { code: "EIO" });
      return realRename(source, destination);
    });
    const unlinkSpy = vi.spyOn(fs, "unlink");
    const result = await f.run("export", name, "--out", out);
    // Check preservation first so both overwrite and cleanup-deletion regressions are visible.
    expect(await readFile(out, "utf8")).toBe("other writer");
    expect(result.code).toBe(2);
    expect(result.text).toBe(`error: ${out} already exists. Nothing was written: export never replaces a file, so give another --out path.\n`);
    expect(unlinkSpy).not.toHaveBeenCalledWith(out);
    expect((await readdir(f.dir)).sort()).toEqual(["raced.jsonl", "token"]);
  });
  it("reports filesystem failure without leaving a destination", async () => {
    const f = await fixture(), out = join(f.dir, "absent", "rows.jsonl");
    expect((await f.run("export", name, "--out", out)).code).toBe(1);
    expect(await readdir(f.dir)).toEqual(["token"]);
  });
  it("requires explicit deletion confirmation before a request", async () => {
    const f = await fixture();
    expect((await f.run("delete", name)).code).toBe(2); expect(f.seen).toEqual([]);
    expect(await f.run("delete", name, "--yes")).toEqual({ code: 0, text: "Deleted Sample_1 (1 rows).\n" });
    expect(f.seen[0]?.method).toBe("DELETE"); expect(f.seen[0]?.url).toBe("/studio/v1/datasets/Sample_1");
  });
  it.each([
    ["unknown"], ["get"], ["list", "extra"], ["get", name, "extra"], ["list", "--yes"],
    ["export", name, "--json"], ["delete", name, "--yes", "--json"], ["list", "--json", "--json"],
    ["get", name, "--out", "file"], ["export", name, "--out"], ["export", name, "--out", ""],
    ["list", "--unknown"], ["list", "--timeout", "0"], ["list", "--timeout", "NaN"],
    ["list", "--timeout", "2147484"], ["list", "--timeout", "-1"], ["list", "--timeout"],
    ["list", "--timeout", "1", "--timeout", "2"]
  ])("rejects usage %j without HTTP", async (...args) => {
    const f = await fixture(); expect((await f.run(...args)).code).toBe(2); expect(f.seen).toEqual([]);
  });
  it.each(["../escape", "a/b", "a%2Fb", "_first", "-first", "a.b", "a\n", "a\r", "é", "a".repeat(65)])("rejects dataset name %j", async (target) => {
    const f = await fixture(); expect((await f.run("get", target)).code).toBe(2); expect(f.seen).toEqual([]);
  });
  it.each(["http://example.invalid", "https://user:pass@example.invalid", "ftp://localhost", "https://example.invalid?", "https://example.invalid#", "not a URL"])("refuses server %s", async (url) => {
    const f = await fixture(), spy = vi.spyOn(globalThis, "fetch");
    expect((await f.invoke(["list", "--server", url, "--token-file", f.tokenFile])).code).toBe(2);
    expect(spy).not.toHaveBeenCalled();
  });
  it("supports env fallbacks and existing /studio/v1 prefixes", async () => {
    const f = await fixture();
    vi.stubEnv("OMEGA_DATASETS_SERVER", `${f.url}/studio/v1/`); vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", f.tokenFile);
    expect((await f.invoke(["list"])).code).toBe(0); expect(f.seen[0]?.url).toBe("/studio/v1/datasets");
    vi.stubEnv("OMEGA_DATASETS_SERVER", "invalid"); vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", "absent");
    expect((await f.run("list")).code).toBe(0);
  });
  it("refuses missing configuration and malformed tokens before HTTP", async () => {
    const f = await fixture(); vi.stubEnv("OMEGA_DATASETS_SERVER", ""); vi.stubEnv("OMEGA_DATASETS_TOKEN_FILE", "");
    expect((await f.invoke(["list"])).code).toBe(2);
    for (const token of ["", "short", `${"a".repeat(20)}\nother`, "!".repeat(32)]) {
      await writeFile(f.tokenFile, token); expect((await f.run("list")).code).toBe(2);
    }
    expect(f.seen).toEqual([]);
  });
  it("accepts RFC 6750 bearer characters including padding", async () => {
    const f = await fixture(), token = "Ab09._~+/-".repeat(3) + "=="; await writeFile(f.tokenFile, token);
    expect((await f.run("list")).code).toBe(0); expect(f.seen[0]?.authorization).toBe(`Bearer ${token}`);
  });
  it("reports missing token files without leaking the path", async () => {
    const f = await fixture(); await rm(f.tokenFile);
    const result = await f.run("list"); expect(result.code).toBe(1); expect(result.text).not.toContain(f.tokenFile); expect(f.seen).toEqual([]);
  });
  it("never follows redirects", async () => {
    const target = await fixture(), f = await fixture({ status: 302, location: target.url, raw: "" });
    expect((await f.run("list")).code).toBe(1); expect(target.seen).toEqual([]); expect(f.seen).toHaveLength(1);
  });
  it("times out a stalled response", async () => {
    const f = await fixture({ stall: true }); expect((await f.run("list", "--timeout", "0.03")).code).toBe(1);
  });
  it.each([
    { raw: "not JSON" }, { raw: "x".repeat(1048577) }, { body: null }, { body: [] },
    { body: { ...listing, protocol: "wrong" } }, { body: { ...listing, datasets: null } },
    { body: { ...listing, datasets: [{ name, rows: -1, updatedAt: null, entries: [] }] } },
    { body: { ...listing, datasets: [{ name, rows: 1, updatedAt: null, entries: null }] } },
    { status: 201, body: listing }, { status: 401, body: { error: { message: "denied" } } }
  ])("rejects invalid list response %#", async (reply) => {
    const f = await fixture(reply); expect((await f.run("list")).code).toBe(1);
  });
  it.each([
    { ...dataset, name: "different" }, { ...dataset, rows: null }, { ...dataset, rows: [null] },
    { ...dataset, rows: [{ id: "row-1" }] }, { ...dataset, rows: [row, row] },
    { ...dataset, rows: [{ ...row, source: {} }] }, { ...dataset, rows: [{ ...row, createdAt: "not a date" }] }
  ])("rejects malformed datasets before exporting", async (body) => {
    const f = await fixture({ body }), out = join(f.dir, "rows.jsonl");
    expect((await f.run("export", name, "--out", out)).code).toBe(1); expect(await readdir(f.dir)).toEqual(["token"]);
  });
  it("rejects non-finite parsed JSON numbers rather than silently exporting null", async () => {
    const f = await fixture({ raw: '{"protocol":"studio-datasets/1","name":"Sample_1","location":null,"rows":[{"id":"row-1","input":1e400,"output":null,"source":null,"createdAt":null}]}' });
    expect((await f.run("export", name, "--out", join(f.dir, "rows.jsonl"))).code).toBe(1);
  });
  it("accepts complete source metadata and a 64-character dataset name", async () => {
    const target = "A".repeat(64), source = { runId: "run-1", nodeId: "node-1", superstep: 0, entryId: "agent-1" };
    const body = { ...dataset, name: target, rows: [{ ...row, source, createdAt: "2026-11-17T00:00:00Z" }] };
    const f = await fixture({ body }), result = await f.run("get", target, "--json");
    expect(result.code).toBe(0); expect(JSON.parse(result.text)).toEqual(body);
    expect(f.seen[0]?.url).toBe(`/studio/v1/datasets/${target}`);
  });
  it("redacts numeric bearer tokens while preserving valid JSON", async () => {
    const f = await fixture(), token = "100000000000000000000";
    await writeFile(f.tokenFile, token);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ...dataset, rows: [{ ...row, input: Number(token) }] })));
    const result = await f.run("get", name, "--json");
    expect(result.code).toBe(0); expect(result.text).not.toContain(token); expect(() => JSON.parse(result.text)).not.toThrow();
    expect(result.text).toContain("[redacted]");
  });
  it("rejects malformed delete receipts", async () => {
    const f = await fixture({ body: { protocol, dataset: "wrong", rows: 1 } });
    expect((await f.run("delete", name, "--yes")).code).toBe(1);
  });
  it.each(["dataset_not_found", "unrecognized"])('prints only a safe code and status for server error %s', async (code) => {
    const f = await fixture(), sample = `${f.token}+/=`;
    await writeFile(f.tokenFile, sample);
    const message = `missing\n\u001b[31m ${sample} ${encodeURIComponent(sample)} ${sample.slice(3, 15)}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: { code, message } }, { status: 404 }));
    const result = await f.run("get", name);
    expect(result.code).toBe(1);
    expect(result.text === `error: ${code === "dataset_not_found" ? code : "request_failed"} (HTTP 404)\n`).toBe(true);
  });
  it("redacts decoded token values and keys in JSON and exported files", async () => {
    const f = await fixture(), reflected = { ...dataset, rows: [{ ...row, input: { [f.token]: f.token }, output: "\u001b\u0085\u2028\u2029" }] };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(reflected)));
    for (const args of [["get", name, "--json"], ["get", name], ["export", name, "--out", join(f.dir, "loop-export.jsonl")]]) {
      const result = await f.run(...args); expect(result.code).toBe(0); expect(result.text).not.toContain(f.token);
      expect(result.text).not.toContain("\u001b"); expect(result.text).not.toContain("\u0085"); expect(result.text).not.toContain("\u2028");
    }
    const json = await f.run("get", name, "--json"); expect(json.text.split("\n")).toHaveLength(2); expect(() => JSON.parse(json.text)).not.toThrow();
    const out = join(f.dir, "redacted.jsonl"); expect((await f.run("export", name, "--out", out)).code).toBe(0);
    expect(await readFile(out, "utf8")).not.toContain(f.token);
  });
  it("does not trust inherited response metadata", async () => {
    const f = await fixture();
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text: string) => text === "inherited" ? Object.create(listing) as unknown : parse(text));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("inherited"));
    expect((await f.run("list")).code).toBe(1);
  });
});
