import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPLETION_SPEC } from "./completions-templates.js";
import { datasetsCommand, DATASETS_COMMAND_USAGE } from "./datasets-command.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";

// `omega datasets rows add|update|rm|add-run` against loopback stubs of the Studio row routes
// (studio-protocol conformance/openapi-datasets.ts: addDatasetRow, updateDatasetRow, deleteDatasetRow, previewDatasetRow).
// Every value here is synthetic.

const exec = promisify(execFile);
const protocol = "studio-datasets/1", name = "Sample_1", rowId = "row-fixture-a", runId = "run-fixture-a", nodeId = "answer-node";
const handRow = { id: rowId, input: { question: "fixture question" }, output: "fixture answer", source: null, createdAt: "2026-11-17T00:00:00Z" };
const source = { runId, nodeId, superstep: 3, entryId: "agent-fixture" };
const stepRow = { id: "row-fixture-b", input: { question: "kept from a run" }, output: "run answer", source, createdAt: "2026-11-17T00:00:00Z" };
const added = { protocol, dataset: name, row: handRow, rows: 4 };
const updated = { protocol, dataset: name, row: handRow, rows: 4 };
const deleted = { protocol, dataset: name, rowId, rows: 3 };
const preview = { protocol, input: stepRow.input, output: stepRow.output, source };
const addedFromRun = { protocol, dataset: name, row: stepRow, rows: 5 };

interface Reply { status: number; body?: unknown; raw?: string }
interface Seen { method: string; url: string; authorization: string | undefined; contentType: string | undefined; key: string | undefined; body: string }
type Answer = (seen: Seen) => Reply | undefined;

const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** The default answer of each row route, by method and path. */
const routes: Answer = ({ method, url }) => {
  if (method === "POST" && url === `/studio/v1/datasets/${name}/rows`) return { status: 201, body: added };
  if (method === "PATCH" && url === `/studio/v1/datasets/${name}/rows/${rowId}`) return { status: 200, body: updated };
  if (method === "DELETE" && url === `/studio/v1/datasets/${name}/rows/${rowId}`) return { status: 200, body: deleted };
  if (method === "GET" && url.startsWith(`/studio/v1/runs/${runId}/test-row?`)) return { status: 200, body: preview };
  return undefined;
};

async function fixture(answer: Answer = routes) {
  const dir = await mkdtemp(join(tmpdir(), "omega-datasets-rows-")); directories.push(dir);
  const token = randomBytes(32).toString("base64url"), tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const headers = req.headers;
      const record: Seen = {
        method: ownField(req, "method") ?? "", url: ownField(req, "url") ?? "", body: Buffer.concat(chunks).toString("utf8"),
        authorization: ownField(headers, "authorization"), contentType: ownField(headers, "content-type"),
        key: ownField(headers, "idempotency-key") as string | undefined
      };
      seen.push(record);
      const reply = answer(record) ?? { status: 404, body: { error: { code: "not_found", message: "no route" } } };
      res.writeHead(ownField(reply, "status") ?? 500, { "content-type": "application/json" });
      res.end(ownField(reply, "raw") ?? JSON.stringify(ownField(reply, "body")));
    });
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

const lines = (text: string) => text.split("\n").filter((line) => line !== "");

describe("omega datasets rows add", () => {
  it("sends one POST shaped as { input, output } and prints the new row id", async () => {
    const f = await fixture();
    const result = await f.run("rows", "add", name, "--input", '{"question":"fixture question"}', "--expected", '"fixture answer"');
    expect(result).toEqual({ code: 0, text: `Added row ${rowId} to ${name} (4 rows).\n` });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "POST", url: `/studio/v1/datasets/${name}/rows`, authorization: `Bearer ${f.token}`, contentType: "application/json" });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ input: { question: "fixture question" }, output: "fixture answer" });
  });

  it("sends only input when --expected is absent, and keeps JSON null as an input", async () => {
    const f = await fixture();
    expect((await f.run("rows", "add", name, "--input", "null")).code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ input: null });
  });

  it("reads --input @file and --expected @file before the one request", async () => {
    const f = await fixture(), input = join(f.dir, "input.json"), expected = join(f.dir, "expected.json");
    await writeFile(input, JSON.stringify({ question: "from a file" })); await writeFile(expected, JSON.stringify(["listed", 2]));
    expect((await f.run("rows", "add", name, "--input", `@${input}`, "--expected", `@${expected}`)).code).toBe(0);
    expect(f.seen).toHaveLength(1);
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ input: { question: "from a file" }, output: ["listed", 2] });
  });

  it("sends a fresh Idempotency-Key on each add, and reuses --idempotency-key when given", async () => {
    const f = await fixture();
    await f.run("rows", "add", name, "--input", "1"); await f.run("rows", "add", name, "--input", "1");
    const [first, second] = f.seen.map((seen) => seen.key);
    expect(first).toMatch(/^[\x21-\x7e]{1,255}$/); expect(second).toMatch(/^[\x21-\x7e]{1,255}$/); expect(first).not.toBe(second);
    expect((await f.run("rows", "add", name, "--input", "1", "--idempotency-key", "fixture-row-key")).code).toBe(0);
    expect(f.seen[2]?.key).toBe("fixture-row-key");
  });

  it("never retries a failed POST and prints the key it sent with a next step", async () => {
    const f = await fixture();
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const result = await f.run("rows", "add", name, "--input", "1");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.code).toBe(1);
    const init = fetcher.mock.calls[0]?.[1] as RequestInit;
    const key = new Headers(init.headers).get("idempotency-key");
    expect(key).toBeTruthy();
    expect(result.text).toContain("error: request_failed:");
    expect(result.text).toContain(`--idempotency-key ${key}`);
    expect(result.text).toContain(`omega datasets get ${name}`);
  });

  it("prints the complete answer as one JSON line with --json", async () => {
    const f = await fixture(), result = await f.run("rows", "add", name, "--input", "1", "--json");
    expect(result.code).toBe(0); expect(lines(result.text)).toHaveLength(1); expect(JSON.parse(result.text)).toEqual(added);
  });

  it("refuses --metadata, which the row request does not carry, before any request", async () => {
    const f = await fixture();
    const refused = await f.run("rows", "add", name, "--input", "1", "--metadata", "{}");
    expect(refused).toEqual({ code: 2, text: "error: invalid_request: Unknown or repeated option.\n" });
    expect(f.seen).toEqual([]);
  });
});

describe("omega datasets rows @file bounds", () => {
  const refusal = (flag: string) => `error: invalid_request: Could not read ${flag} @file: use a readable regular file of at most 1 MiB.\n`;

  it.each(["--input", "--expected"])("refuses an oversized %s @file before any request, naming no path or content", async (flag) => {
    const f = await fixture(), file = join(f.dir, "oversized.json");
    const json = JSON.stringify({ fixtureValue: "fixture-dataset-row-value" });
    await writeFile(file, json + " ".repeat(1_048_578 - Buffer.byteLength(json)));
    const args = flag === "--input" ? ["--input", `@${file}`] : ["--input", "1", "--expected", `@${file}`];
    const result = await f.run("rows", "add", name, ...args);
    expect(result).toEqual({ code: 2, text: refusal(flag) });
    expect(result.text).not.toContain(file); expect(result.text).not.toContain("fixture-dataset-row-value");
    expect(f.seen).toEqual([]);
  });

  it("accepts a file of exactly 1 MiB", async () => {
    const f = await fixture(), file = join(f.dir, "limit.json");
    await writeFile(file, `1${" ".repeat(1_048_575)}`);
    expect((await f.run("rows", "add", name, "--input", `@${file}`)).code).toBe(0);
    expect(f.seen).toHaveLength(1);
  });

  it("refuses a directory and a missing file before any request", async () => {
    const f = await fixture(), directory = join(f.dir, "input-directory");
    await mkdir(directory);
    for (const target of [directory, join(f.dir, "absent.json")]) {
      expect(await f.run("rows", "add", name, "--input", `@${target}`)).toEqual({ code: 2, text: refusal("--input") });
    }
    expect(f.seen).toEqual([]);
  });

  it("refuses a FIFO without blocking or making any request", async (context) => {
    const f = await fixture(), fifo = join(f.dir, "input.fifo");
    try { await exec("mkfifo", [fifo], { timeout: 5_000 }); } catch (error) {
      if (ownField(error as object, "code") === "ENOENT") { context.skip(); return; }
      throw error;
    }
    expect(await f.run("rows", "update", name, rowId, "--input", `@${fifo}`)).toEqual({ code: 2, text: refusal("--input") });
    expect(f.seen).toEqual([]);
  });

  it("refuses a bare @ and a file that is not JSON", async () => {
    const f = await fixture(), file = join(f.dir, "text.json");
    await writeFile(file, "not json");
    expect(await f.run("rows", "add", name, "--input", "@")).toEqual({ code: 2, text: "error: invalid_request: --input @file needs a file path.\n" });
    expect(await f.run("rows", "add", name, "--input", `@${file}`)).toEqual({ code: 2, text: "error: invalid_request: --input must be JSON or @file containing JSON.\n" });
    expect(await f.run("rows", "add", name, "--input", "1", "--expected", "{broken")).toEqual({ code: 2, text: "error: invalid_request: --expected must be JSON or @file containing JSON.\n" });
    expect(await f.run("rows", "add", name, "--input", "1e400")).toEqual({ code: 2, text: "error: invalid_request: --input must be JSON or @file containing JSON.\n" });
    expect(f.seen).toEqual([]);
  });
});

describe("omega datasets rows update", () => {
  it("sends one PATCH with only the fields given", async () => {
    const f = await fixture();
    const result = await f.run("rows", "update", name, rowId, "--expected", "null");
    expect(result).toEqual({ code: 0, text: `Updated row ${rowId} in ${name} (4 rows).\n` });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "PATCH", url: `/studio/v1/datasets/${name}/rows/${rowId}`, contentType: "application/json" });
    expect(JSON.parse(f.seen[0]!.body)).toEqual({ output: null });
    expect((await f.run("rows", "update", name, rowId, "--input", '{"question":"changed"}', "--expected", '"new"')).code).toBe(0);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ input: { question: "changed" }, output: "new" });
  });

  it("exits 2 before any token read or request when no field is given", async () => {
    const f = await fixture();
    const result = await f.invoke(["rows", "update", name, rowId, "--server", f.url, "--token-file", join(f.dir, "absent-token")]);
    expect(result).toEqual({ code: 2, text: "error: invalid_request: datasets rows update needs --input or --expected (or both).\n" });
    expect(f.seen).toEqual([]);
  });

  it("refuses an invalid row id before any request", async () => {
    const f = await fixture();
    for (const bad of ["a/b", "row id", "x".repeat(129)]) {
      expect(await f.run("rows", "update", name, bad, "--input", "1")).toEqual({ code: 2, text: "error: invalid_request: Invalid row id: use 1-128 letters, digits, _ . : or -.\n" });
    }
    expect(f.seen).toEqual([]);
  });

  it("checks that the answer is the row it asked to change", async () => {
    const f = await fixture(() => ({ status: 200, body: { ...updated, row: { ...handRow, id: "row-fixture-other" } } }));
    expect(await f.run("rows", "update", name, rowId, "--input", "1")).toEqual({ code: 1, text: `error: invalid_response: Invalid dataset row response.\nnext: the change may have been applied; check with omega datasets get ${name}.\n` });
  });
});

describe("omega datasets rows rm", () => {
  it("needs --yes, refused before any token read or request", async () => {
    const f = await fixture();
    const result = await f.invoke(["rows", "rm", name, rowId, "--server", f.url, "--token-file", join(f.dir, "absent-token")]);
    expect(result).toEqual({ code: 2, text: "error: invalid_request: Removing a row requires --yes.\n" });
    expect(f.seen).toEqual([]);
  });

  it("sends one DELETE with --yes and says how many rows remain", async () => {
    const f = await fixture();
    expect(await f.run("rows", "rm", name, rowId, "--yes")).toEqual({ code: 0, text: `Removed row ${rowId} from ${name} (3 rows left).\n` });
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]).toMatchObject({ method: "DELETE", url: `/studio/v1/datasets/${name}/rows/${rowId}`, body: "" });
    const json = await f.run("rows", "rm", name, rowId, "--yes", "--json");
    expect(json.code).toBe(0); expect(JSON.parse(json.text)).toEqual(deleted);
  });
});

describe("omega datasets rows add-run", () => {
  it("GETs the test-row preview, then POSTs the step pinned to the previewed superstep", async () => {
    const f = await fixture((seen) => seen.method === "POST" ? { status: 201, body: addedFromRun } : routes(seen));
    const result = await f.run("rows", "add-run", name, runId, "--node", nodeId);
    expect(result.code).toBe(0);
    expect(f.seen.map((seen) => `${seen.method} ${seen.url}`)).toEqual([
      `GET /studio/v1/runs/${runId}/test-row?nodeId=${nodeId}`, `POST /studio/v1/datasets/${name}/rows`
    ]);
    expect(JSON.parse(f.seen[1]!.body)).toEqual({ step: { runId, nodeId, superstep: 3 } });
    expect(f.seen[1]?.key).toBeTruthy();
    expect(lines(result.text)[0]).toBe(`Took run ${runId} node ${nodeId} superstep 3 as row row-fixture-b in ${name} (5 rows).`);
    expect(result.text).toContain('input: {"question":"kept from a run"}');
    expect(result.text).toContain('expected: "run answer"');
  });

  it("passes --superstep to the preview", async () => {
    const f = await fixture((seen) => seen.method === "POST" ? { status: 201, body: addedFromRun } : routes(seen));
    expect((await f.run("rows", "add-run", name, runId, "--node", nodeId, "--superstep", "3")).code).toBe(0);
    expect(f.seen[0]?.url).toBe(`/studio/v1/runs/${runId}/test-row?nodeId=${nodeId}&superstep=3`);
  });

  it("--dry-run sends only the preview GET and prints what would be kept", async () => {
    const f = await fixture();
    const result = await f.run("rows", "add-run", name, runId, "--node", nodeId, "--dry-run");
    expect(result.code).toBe(0);
    expect(f.seen.map((seen) => seen.method)).toEqual(["GET"]);
    expect(lines(result.text)).toEqual([
      `Run ${runId} node ${nodeId} superstep 3 would add (nothing written):`,
      'input: {"question":"kept from a run"}', 'expected: "run answer"'
    ]);
    const json = await f.run("rows", "add-run", name, runId, "--node", nodeId, "--dry-run", "--json");
    expect(JSON.parse(json.text)).toEqual(preview); expect(f.seen.map((seen) => seen.method)).toEqual(["GET", "GET"]);
  });

  it("prints the added answer as one JSON line with --json", async () => {
    const f = await fixture((seen) => seen.method === "POST" ? { status: 201, body: addedFromRun } : routes(seen));
    const result = await f.run("rows", "add-run", name, runId, "--node", nodeId, "--json");
    expect(result.code).toBe(0); expect(lines(result.text)).toHaveLength(1); expect(JSON.parse(result.text)).toEqual(addedFromRun);
  });

  it("refuses a missing --node and a bad --superstep before any request", async () => {
    const f = await fixture();
    expect(await f.run("rows", "add-run", name, runId)).toEqual({ code: 2, text: "error: invalid_request: datasets rows add-run needs --node <nodeId>.\n" });
    for (const bad of ["-1", "1.5", "01", "x", "1e3", " 1"]) {
      expect(await f.run("rows", "add-run", name, runId, "--node", nodeId, "--superstep", bad))
        .toEqual({ code: 2, text: "error: invalid_request: --superstep must be a whole number of at least 0.\n" });
    }
    expect(f.seen).toEqual([]);
  });

  it("does not POST when the preview is not the step asked for", async () => {
    const f = await fixture(() => ({ status: 200, body: { ...preview, source: { ...source, nodeId: "other-node" } } }));
    expect(await f.run("rows", "add-run", name, runId, "--node", nodeId)).toEqual({ code: 1, text: "error: invalid_response: Invalid dataset row response.\n" });
    expect(f.seen.map((seen) => seen.method)).toEqual(["GET"]);
  });

  it("refuses an added row whose source is not the previewed step", async () => {
    const other = { ...addedFromRun, row: { ...stepRow, source: { ...source, superstep: 4 } } };
    const f = await fixture((seen) => seen.method === "POST" ? { status: 201, body: other } : routes(seen));
    const result = await f.run("rows", "add-run", name, runId, "--node", nodeId);
    expect(result.code).toBe(1); expect(lines(result.text)[0]).toBe("error: invalid_response: Invalid dataset row response.");
  });
});

describe("omega datasets rows refusals", () => {
  const refused = (code: string, status: number): Answer => () => ({ status, body: { error: { code, message: "fixture refusal" } } });
  it.each([
    ["update", "dataset_not_found", 404, `next: omega datasets get ${name} lists the dataset's rows and their ids.`],
    ["rm", "dataset_not_found", 404, `next: omega datasets get ${name} lists the dataset's rows and their ids.`],
    ["add-run", "not_found", 404, "next: check the run id; omega runs list shows this server's runs."],
    ["add-run", "invalid_dataset", 422, "next: the run has no such step, or no stored input; check --node and --superstep against the run."],
    ["add", "invalid_dataset", 409, `next: fix or remove the line the server names in ${name}.jsonl, or use another dataset (one holds at most 10000 rows).`],
    ["add", "invalid_request", 400, "next: check the dataset name, the row id and the JSON values; omega datasets --help lists each form."],
    ["add", "body_too_large", 413, "next: send a smaller --input or --expected."],
    ["update", "unauthorized", 401, "next: give this server's own token (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile)."],
    ["update", "invalid_token", 401, "next: give this server's own token, not its sha256 digest (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile)."],
    ["rm", "origin_forbidden", 403, "next: use the server URL that omega dev or omega serve printed."],
    ["add", "idempotency_conflict", 422, "next: this --idempotency-key was used for another request; use a new key."],
    ["add", "idempotency_in_flight", 409, "next: the first request with this key has not answered yet; wait, then repeat it with the same --idempotency-key."]
  ])("rows %s: %s (HTTP %i) exits 1 with its next step", async (verb, code, status, next) => {
    const f = await fixture(refused(code, status));
    const args = verb === "add" ? ["--input", "1"] : verb === "update" ? [rowId, "--input", "1"] : verb === "rm" ? [rowId, "--yes"] : [runId, "--node", nodeId];
    const result = await f.run("rows", verb, name, ...args);
    expect(result).toEqual({ code: 1, text: `error: ${code} (HTTP ${status})\n${next}\n` });
    expect(f.seen).toHaveLength(1);
  });

  it("names neither the server's message nor an unrecognized code", async () => {
    const f = await fixture(() => ({ status: 500, body: { error: { code: "fixture_unknown_code", message: "fixture-dataset-row-value" } } }));
    const result = await f.run("rows", "rm", name, rowId, "--yes");
    expect(result).toEqual({ code: 1, text: "error: request_failed (HTTP 500)\nnext: check that the Studio server is running and reachable, then try again.\n" });
  });

  it.each([
    ["add", { status: 200, body: added }], ["add", { status: 201, body: { ...added, protocol: "wrong" } }],
    ["add", { status: 201, body: { ...added, dataset: "Other" } }], ["add", { status: 201, body: { ...added, row: { id: rowId } } }],
    ["add", { status: 201, body: { ...added, rows: -1 } }], ["add", { status: 201, body: { ...added, row: { ...handRow, source } } }],
    ["add", { status: 201, raw: "null" }], ["add", { status: 201, raw: '{"protocol":"studio-datasets/1","dataset":"Sample_1","row":{"id":"row-fixture-a","input":1e400,"output":null,"source":null,"createdAt":null},"rows":1}' }],
    ["update", { status: 200, body: { ...updated, rows: "4" } }], ["rm", { status: 200, body: { ...deleted, rowId: "row-fixture-other" } }],
    ["rm", { status: 200, body: { protocol, dataset: name, rows: 3 } }], ["add-run", { status: 200, body: { ...preview, source: null } }],
    ["add-run", { status: 200, body: { protocol, input: 1, source } }]
  ] as const)("rows %s refuses an answer of the wrong shape: %#", async (verb, reply) => {
    const f = await fixture(() => reply as Reply);
    const args = verb === "add" ? ["--input", "1"] : verb === "update" ? [rowId, "--input", "1"] : verb === "rm" ? [rowId, "--yes"] : [runId, "--node", nodeId, "--dry-run"];
    const result = await f.run("rows", verb, name, ...args);
    expect(result.code).toBe(1); expect(lines(result.text)[0]).toBe("error: invalid_response: Invalid dataset row response.");
  });

  it("an answer over 1 MiB to a write says the write may have happened", async () => {
    const big = JSON.stringify({ ...added, row: { ...handRow, input: "x".repeat(1_048_576) } });
    const f = await fixture((seen) => seen.method === "POST" ? { status: 201, raw: big } : { status: 200, raw: big });
    const add = await f.run("rows", "add", name, "--input", "1");
    expect(add.code).toBe(1); expect(lines(add.text)[0]).toBe("error: payload_too_large: Server response exceeds 1 MiB.");
    expect(add.text).toContain(`--idempotency-key ${f.seen[0]?.key}`);
    const update = await f.run("rows", "update", name, rowId, "--input", "1");
    expect(update).toEqual({ code: 1, text: `error: payload_too_large: Server response exceeds 1 MiB.\nnext: the change may have been applied; check with omega datasets get ${name}.\n` });
  });

  it("a failed add's answer of the wrong shape still says the row may have been added", async () => {
    const f = await fixture(() => ({ status: 201, body: { ...added, protocol: "wrong" } }));
    const result = await f.run("rows", "add", name, "--input", "1");
    expect(result.code).toBe(1);
    expect(result.text).toContain(`--idempotency-key ${f.seen[0]?.key}`);
  });
});

describe("omega datasets rows usage", () => {
  it.each([
    [["rows"], "Unknown datasets rows action: use add, update, rm or add-run."],
    [["rows", "copy", name], "Unknown datasets rows action: use add, update, rm or add-run."],
    [["rows", "add", name], "datasets rows add needs --input <json|@file>."],
    [["rows", "add", "bad.name", "--input", "1"], "Invalid dataset name: use 1-64 letters, digits, _ or -, starting with a letter or digit."],
    [["rows", "add", name, "extra", "--input", "1"], "Wrong number of arguments."],
    [["rows", "update", name, "--input", "1"], "Wrong number of arguments."],
    [["rows", "rm", name, rowId, "--yes", "--input", "1"], "Unknown or repeated option."],
    [["rows", "add", name, "--input", "1", "--input", "2"], "Unknown or repeated option."],
    [["rows", "add", name, "--input", "1", "--yes"], "Unknown or repeated option."],
    [["rows", "update", name, rowId, "--input", "1", "--idempotency-key", "fixture-row-key"], "Unknown or repeated option."],
    [["rows", "add-run", name, runId, "--node", nodeId, "--input", "1"], "Unknown or repeated option."],
    [["rows", "add-run", name, "run\u0007bell", "--node", nodeId], "Invalid run id: use 1-200 characters without control characters."],
    [["rows", "add-run", name, runId, "--node", "x".repeat(201)], "Invalid --node: use 1-200 characters without control characters."],
    [["rows", "add", name, "--input", "1", "--idempotency-key", "p.v1.fixture"], "--idempotency-key must be 1 to 255 visible ASCII characters, not starting with p.v1. or batch-."],
    [["rows", "add", name, "--input", "1", "--idempotency-key", "fixture key"], "--idempotency-key must be 1 to 255 visible ASCII characters, not starting with p.v1. or batch-."]
  ])("refuses %j before any request", async (args, message) => {
    const f = await fixture();
    expect(await f.run(...args)).toEqual({ code: 2, text: `error: invalid_request: ${message}\n` });
    expect(f.seen).toEqual([]);
  });

  it("documents every verb in the usage, and in help without configuration or HTTP", async () => {
    expect(DATASETS_COMMAND_USAGE).toEqual(expect.arrayContaining([
      "omega datasets rows add <name> --input <json|@file> [--expected <json|@file>] [--idempotency-key <key>] [--json] [--server <url> --token-file <path>] [--timeout <s>]",
      "omega datasets rows update <name> <rowId> [--input <json|@file>] [--expected <json|@file>] [--json] [--server <url> --token-file <path>] [--timeout <s>]",
      "omega datasets rows rm <name> <rowId> --yes [--json] [--server <url> --token-file <path>] [--timeout <s>]",
      "omega datasets rows add-run <name> <runId> --node <nodeId> [--superstep <n>] [--dry-run] [--idempotency-key <key>] [--json] [--server <url> --token-file <path>] [--timeout <s>]"
    ]));
    const f = await fixture(), fetcher = vi.spyOn(globalThis, "fetch");
    for (const args of [["rows", "--help"], ["rows", "add", "--help"]]) {
      const result = await f.invoke(args);
      expect(result.code).toBe(0); expect(result.text).toContain("omega datasets rows add-run <name> <runId> --node <nodeId>");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("has one option-source row per new option, and rows in the completions", () => {
    for (const option of ["--input", "--expected", "--idempotency-key", "--node", "--superstep", "--dry-run", "--json", "--yes"]) {
      expect(sourcesOf("datasets", option), option).toHaveLength(1);
    }
    expect(sourcesOf("datasets", "--yes")[0]?.authored).toContain("rows rm");
    expect(sourcesOf("datasets", "--json")[0]?.authored).toContain("rows");
    const datasets = COMPLETION_SPEC.commands.find((command) => command.name === "datasets");
    expect(datasets?.subcommands?.map((sub) => sub.name)).toContain("rows");
  });
});

describe("omega datasets rows masking", () => {
  it("never prints this session's bearer in text, JSON or refusals", async () => {
    let token = "";
    const reflect = () => ({ ...added, row: { ...handRow, input: { [token]: token }, output: `fixture ${token}` } });
    const f = await fixture((seen) => seen.method === "GET" ? { status: 200, body: { ...preview, input: token } }
      : seen.method === "POST" ? { status: 201, body: reflect() } : { status: 401, body: { error: { code: "unauthorized", message: token } } });
    token = f.token;
    for (const args of [["add", name, "--input", "1"], ["add", name, "--input", "1", "--json"], ["update", name, rowId, "--input", "1"],
      ["add-run", name, runId, "--node", nodeId, "--dry-run"], ["add-run", name, runId, "--node", nodeId, "--dry-run", "--json"]]) {
      const result = await f.run("rows", ...args);
      expect(result.text, args.join(" ")).not.toContain(token);
    }
    const json = await f.run("rows", "add", name, "--input", "1", "--json");
    expect(json.code).toBe(0); expect(json.text).toContain("[redacted]"); expect(() => JSON.parse(json.text)).not.toThrow();
  });
});

describe("omega datasets rows: lens fixes", () => {
  it.each([
    ["add", 503, ["--input", "1"]], ["add", 500, ["--input", "1"]], ["add-run", 502, [runId, "--node", nodeId]]
  ] as const)("rows %s: a %i answer after the POST says the row may already be written, with the key", async (verb, status, rest) => {
    const f = await fixture((seen) => seen.method === "POST" ? { status, body: { error: { code: "fixture_unknown_code", message: "fixture" } } } : routes(seen));
    const result = await f.run("rows", verb, name, ...rest);
    expect(result.code).toBe(1);
    const post = f.seen.filter((seen) => seen.method === "POST");
    expect(post).toHaveLength(1);
    expect(result.text).toContain("may have been added");
    expect(result.text).toContain(`--idempotency-key ${post[0]?.key}`);
    expect(result.text).not.toContain("then try again");
  });

  it("rows add: a 4xx refusal keeps its own next step, not the lost-answer step", async () => {
    const f = await fixture(() => ({ status: 413, body: { error: { code: "body_too_large", message: "fixture" } } }));
    const result = await f.run("rows", "add", name, "--input", "1");
    expect(result).toEqual({ code: 1, text: "error: body_too_large (HTTP 413)\nnext: send a smaller --input or --expected.\n" });
  });

  it("rows add-run: the lost-answer step names the superstep the row took, so the repeat matches the key", async () => {
    const f = await fixture((seen) => seen.method === "POST" ? { status: 503, body: {} } : routes(seen));
    const result = await f.run("rows", "add-run", name, runId, "--node", nodeId);
    expect(result.code).toBe(1);
    expect(result.text).toContain(`--idempotency-key ${f.seen.find((seen) => seen.method === "POST")?.key} --superstep 3`);
  });

  it.each(["rows|update|.", "rows|update|..", "rows|rm|.", "rows|rm|..", "rows|add-run|.", "rows|add-run|.."])("refuses the dots-only id %s before any request", async (spec) => {
    const [family, verb, id] = spec.split("|") as [string, string, string];
    const f = await fixture();
    const rest = verb === "update" ? ["--input", "1"] : verb === "rm" ? ["--yes"] : ["--node", nodeId];
    const result = await f.run(family, verb, name, id, ...rest);
    expect(result.code).toBe(2);
    expect(result.text).toContain("error: invalid_request:");
    expect(f.seen).toEqual([]);
  });

  it("still accepts an id that only contains dots among other characters", async () => {
    const f = await fixture(() => ({ status: 200, body: { ...updated, row: { ...handRow, id: "a.b" } } }));
    expect((await f.run("rows", "update", name, "a.b", "--input", "1")).code).toBe(0);
  });

  it.each(["update", "rm"] as const)("rows %s: a timed-out or wrong-shape answer says the change may have been applied", async (verb) => {
    const args = verb === "update" ? [rowId, "--input", "1"] : [rowId, "--yes"];
    const expected = `next: the change may have been applied; check with omega datasets get ${name}.\n`;
    const f = await fixture();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const lost = await f.run("rows", verb, name, ...args);
    expect(lost.code).toBe(1); expect(lost.text.endsWith(expected)).toBe(true);
    vi.restoreAllMocks();
    const wrong = await fixture(() => ({ status: 200, body: { protocol: "wrong" } }));
    const shape = await wrong.run("rows", verb, name, ...args);
    expect(shape.code).toBe(1); expect(shape.text.endsWith(expected)).toBe(true);
  });
});
