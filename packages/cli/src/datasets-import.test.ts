import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { datasetsCommand, DATASETS_COMMAND_USAGE } from "./datasets-command.js";

// Studio's addDatasetRow (packages/studio/src/datasets/routes.ts): POST /studio/v1/datasets/{name}/rows with
// { input, output? } answers 201 { protocol, dataset, row, rows }. A replayed Idempotency-Key answers the first answer
// again with the response header `idempotent-replayed: true` (receipts/write-receipts.ts). A GET of the dataset
// (getDataset, as `omega datasets get` reads it) answers { protocol, name, location, rows }, and a GET of
// /studio/v1/datasets (listDatasets) answers { protocol, location, datasets: [{ name, rows, updatedAt, entries }] }.
const protocol = "studio-datasets/1";
interface Seen { method: string; url: string; authorization: string | undefined; key: string | undefined; contentType: string | undefined; body: string }
type Behaviour = (index: number, seen: Seen) => { status?: number; replayed?: boolean; raw?: string } | undefined;
/** A GET's answer. By default the dataset holds every row a POST was answered for (`posted`, their ids). */
type Read = (url: string, posted: readonly string[]) => { status?: number; raw?: string } | undefined;
const refusal = (code: string) => JSON.stringify({ error: { code, message: "a synthetic refusal from the stub server" } });
const datasetRow = (id: string) => ({ id, input: {}, output: null, source: null, createdAt: null });
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(behaviour: Behaviour = () => undefined, read: Read = () => undefined) {
  const dir = await mkdtemp(join(tmpdir(), "omega-datasets-import-")); directories.push(dir);
  const token = randomBytes(32).toString("base64url"), tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  // seen: the row POSTs only; reads: the GET paths, in order.
  const seen: Seen[] = [], reads: string[] = [], posted: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "GET") {
        const path = req.url ?? ""; reads.push(path);
        const plan = read(path, posted) ?? {};
        const name = decodeURIComponent(path.split("/")[4] ?? "");
        res.writeHead(plan.status ?? 200, { "content-type": "application/json" });
        res.end(plan.raw ?? JSON.stringify(name === "" ? { protocol, location: null, datasets: [] } : { protocol, name, location: null, rows: posted.map(datasetRow) }));
        return;
      }
      const one = (name: string) => Object.hasOwn(req.headers, name) ? String(req.headers[name]) : undefined;
      const entry: Seen = { method: req.method ?? "", url: req.url ?? "", authorization: one("authorization"), key: one("idempotency-key"), contentType: one("content-type"), body: Buffer.concat(chunks).toString("utf8") };
      const index = seen.push(entry) - 1, plan = behaviour(index, entry) ?? {};
      const dataset = decodeURIComponent(entry.url.split("/")[4] ?? "");
      if ((plan.status ?? 201) < 300) posted.push(`row-${index + 1}`);
      res.writeHead(plan.status ?? 201, { "content-type": "application/json", ...(plan.replayed ? { "idempotent-replayed": "true" } : {}) });
      res.end(plan.raw ?? JSON.stringify({ protocol, dataset, row: { id: `row-${index + 1}`, input: {}, output: null, source: null, createdAt: null }, rows: index + 1 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = async (name: string, text: string) => { const path = join(dir, name); await writeFile(path, text); return path; };
  const run = async (args: readonly string[], connect = true) => {
    let stdout = "", stderr = "";
    const all = connect ? [...args, "--server", url, "--token-file", tokenFile] : [...args];
    const code = await datasetsCommand(all, { stdout: (chunk: string) => { stdout += chunk; }, stderr: (chunk: string) => { stderr += chunk; } } as never);
    // Every failure here is import's own: never the "unknown action" of a command that lacks it.
    expect(stdout, "datasets import must exist").not.toMatch(/Unknown datasets action/);
    return { code, stdout, stderr, args: all };
  };
  return { dir, url, token, tokenFile, seen, reads, file, run };
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
// A CSV body also depends on the chosen columns, so the key covers them too: the same file with other columns is another import.
// A --new-import id adds one line; without it the key is exactly what it was before --new-import existed.
const expectedKey = (dataset: string, text: string, row: number, columns?: [string, string], newImport?: string) =>
  `omega-import-${sha(`${dataset}\n${sha(text)}\n${columns === undefined ? "" : `${columns[0]}\n${columns[1]}\n`}${newImport === undefined ? "" : `new-import ${newImport}\n`}${row}`)}`;
const NEW_IMPORT_ID = /new import ([0-9a-f]{16}\.[0-9a-f]{16})\b/;

const JSONL = [
  JSON.stringify({ input: { question: "What is the capital of France?" }, expected: { answer: "Paris" } }),
  JSON.stringify({ input: "a plain string input" }),
  JSON.stringify({ input: { question: "line one\nline two" }, expected: "both lines" })
].join("\n") + "\n";

describe("omega datasets import: JSONL", () => {
  it("posts each row once, in file order, to the dataset's rows route with the bearer and a JSON body", async () => {
    const f = await fixture(); const path = await f.file("rows.jsonl", JSONL);
    const result = await f.run(["import", "orders", "--from", path]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen.map((request) => [request.method, request.url, request.authorization, request.contentType])).toEqual(
      [0, 1, 2].map(() => ["POST", "/studio/v1/datasets/orders/rows", `Bearer ${f.token}`, "application/json"]));
    expect(f.seen.map((request) => JSON.parse(request.body))).toEqual([
      { input: { question: "What is the capital of France?" }, output: { answer: "Paris" } },
      { input: "a plain string input" },
      { input: { question: "line one\nline two" }, output: "both lines" }
    ]);
    expect(result.stdout).toBe("Imported 3 rows into orders (3 in the file).\n"); expect(result.stdout).not.toContain(f.token);
  });

  it("derives each Idempotency-Key from the dataset name, the file's sha256 and the row number", async () => {
    const f = await fixture(); const path = await f.file("rows.jsonl", JSONL);
    await f.run(["import", "orders", "--from", path]); await f.run(["import", "orders", "--from", path]); await f.run(["import", "returns", "--from", path]);
    expect(f.seen.slice(0, 3).map((request) => request.key)).toEqual([1, 2, 3].map((row) => expectedKey("orders", JSONL, row)));
    expect(f.seen.slice(3, 6).map((request) => request.key)).toEqual(f.seen.slice(0, 3).map((request) => request.key));
    expect(new Set(f.seen.map((request) => request.key)).size).toBe(6);
  });

  it("counts a replayed answer as replayed, not added, and prints one JSON line with --json", async () => {
    const f = await fixture((index) => index < 2 ? { replayed: true } : undefined); const path = await f.file("rows.jsonl", JSONL);
    const text = await f.run(["import", "orders", "--from", path]);
    expect(text.code, text.stdout).toBe(0); expect(text.stdout).toBe("Imported 1 row into orders (3 in the file; 2 already imported in the last 24 h were skipped).\n");
    const g = await fixture((index) => index < 2 ? { replayed: true } : undefined);
    const json = await g.run(["import", "orders", "--from", await g.file("rows.jsonl", JSONL), "--json"]);
    expect(json.code, json.stdout).toBe(0);
    expect(json.stdout.split("\n").length).toBe(2);
    expect(JSON.parse(json.stdout)).toEqual({ dataset: "orders", added: 1, replayed: 2, total: 3 });
  });

  it("stops at the first failed row, names it, prints the command that resumes, and exits 1", async () => {
    const f = await fixture((index) => index === 2 ? { status: 503, raw: "{}" } : undefined); const path = await f.file("rows.jsonl", JSONL + JSONL);
    const result = await f.run(["import", "orders", "--from", path]);
    expect(result.code).toBe(1); expect(f.seen.length).toBe(3);
    expect(result.stdout).toMatch(/row 3\b/);
    expect(result.stdout).toContain(`omega datasets import orders --from ${path}`);
    expect(result.stdout).toMatch(/same command/i);
    // Studio forgets a key after 24 hours (idempotency/write-keys.ts), so the failure line says the re-run is safe only within them.
    expect(result.stdout).toMatch(/run the same command again within 24 hours/i);
    expect(result.stdout).not.toContain(f.token);
  });

  it("prints the whole resume command, never cut, however long its arguments are", async () => {
    const f = await fixture((index) => index === 1 ? { status: 503, raw: "{}" } : undefined);
    const deep = join(f.dir, "a".repeat(150), "b".repeat(150)); await mkdir(deep, { recursive: true });
    const path = join(deep, "rows.jsonl"); await writeFile(path, JSONL);
    expect(path.length).toBeGreaterThan(320);
    const result = await f.run(["import", "orders", "--from", path]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`omega datasets import orders --from ${path} --server ${f.url} --token-file ${f.tokenFile}\n`);
  });

  it("quotes the resume command's arguments POSIX-style and shows control characters as visible escapes, not spaces", async () => {
    const f = await fixture((index) => index === 0 ? { status: 503, raw: "{}" } : undefined);
    const quoted = await f.file("it's a file.jsonl", JSONL);
    const first = await f.run(["import", "orders", "--from", quoted]);
    expect(first.code).toBe(1);
    expect(first.stdout).toContain(`--from '${quoted.replace("'", "'\\''")}' --server`);
    const g = await fixture((index) => index === 0 ? { status: 503, raw: "{}" } : undefined);
    const control = await g.file("tab\there\u001bend.jsonl", JSONL);
    const second = await g.run(["import", "orders", "--from", control]);
    expect(second.code).toBe(1);
    expect(second.stdout).toContain(`--from $'${control.replace("\t", "\\x09").replace("\u001b", "\\x1b")}' --server`);
    expect(second.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });

  it("resumes: the same command again sends the same keys, and the server's replays are reported", async () => {
    const failing = await fixture((index) => index === 1 ? { status: 500, raw: "{}" } : undefined); const path = await failing.file("rows.jsonl", JSONL);
    expect((await failing.run(["import", "orders", "--from", path])).code).toBe(1);
    const again = await fixture((index) => index === 0 ? { replayed: true } : undefined);
    const second = await again.run(["import", "orders", "--from", await again.file("rows.jsonl", JSONL), "--json"]);
    expect(JSON.parse(second.stdout)).toEqual({ dataset: "orders", added: 2, replayed: 1, total: 3 });
    expect(again.seen.map((request) => request.key)).toEqual(failing.seen.slice(0, 1).map((request) => request.key).concat(
      [2, 3].map((row) => expectedKey("orders", JSONL, row))));
  });

  it("sends rows one at a time, never in parallel", async () => {
    let inFlight = 0, peak = 0;
    const f = await fixture(() => undefined);
    const original = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => { inFlight++; peak = Math.max(peak, inFlight); try { return await original(...args); } finally { inFlight--; } });
    expect((await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL.repeat(3))])).code).toBe(0);
    expect(f.seen.length).toBe(9); expect(peak).toBe(1);
  });

  it("writes progress to stderr, at most one line per 100 rows, and the summary to stdout", async () => {
    const f = await fixture(); const rows = Array.from({ length: 250 }, (_, index) => JSON.stringify({ input: `question number ${index}` })).join("\n");
    const result = await f.run(["import", "orders", "--from", await f.file("many.jsonl", rows)]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stderr.trim().split("\n").filter(Boolean).length).toBeLessThanOrEqual(3);
    expect(result.stderr).toMatch(/100/); expect(result.stdout).toBe("Imported 250 rows into orders (250 in the file).\n");
  });

  it("--dry-run validates every row, prints the count, and makes no request (and needs no server)", async () => {
    const f = await fixture(); const path = await f.file("rows.jsonl", JSONL);
    const result = await f.run(["import", "orders", "--from", path, "--dry-run"], false);
    expect(result.code, result.stdout).toBe(0); expect(result.stdout).toMatch(/3 rows/);
    expect(f.seen).toEqual([]);
    const bad = await f.run(["import", "orders", "--from", await f.file("bad.jsonl", `${JSONL}{"nothing":1}\n`), "--dry-run"], false);
    expect(bad.code).toBe(2); expect(bad.stdout).toMatch(/row 4\b/);
  });
});

// Deleting a dataset or a row purges no write keys, so a re-import within 24 hours is answered with replays of rows
// that are gone. After any replay the import reads the dataset back and refuses to report that as a success.
describe("omega datasets import: replayed rows are checked against the dataset", () => {
  const allReplayed = () => ({ replayed: true });

  it("exits 1 when the replayed rows are no longer in the dataset (it was deleted since), and names --new-import", async () => {
    const f = await fixture(allReplayed, () => ({ status: 404, raw: refusal("dataset_not_found") }));
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code, result.stdout).toBe(1);
    expect(f.reads).toEqual(["/studio/v1/datasets/orders"]);
    expect(result.stdout).toMatch(/already imported within the last 24 hours/);
    expect(result.stdout).toMatch(/not in orders \(deleted since\?\)/);
    expect(result.stdout).toMatch(/--new-import/);
    expect(result.stdout).not.toMatch(/Imported|rows added/);
  });

  it("exits 1 when the dataset holds as many rows as were replayed, but not those rows", async () => {
    const f = await fixture(allReplayed, (_path, posted) => ({
      raw: JSON.stringify({ protocol, name: "orders", location: null, rows: posted.map((id) => datasetRow(`other-${id}`)) })
    }));
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code, result.stdout).toBe(1);
    expect(result.stdout).toMatch(/3 rows were recorded as already imported/);
  });

  it("reads the dataset once after a replay and exits 0 when the replayed rows are there", async () => {
    const f = await fixture((index) => index === 0 ? { replayed: true } : undefined);
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.reads).toEqual(["/studio/v1/datasets/orders"]);
    expect(result.stdout).toBe("Imported 2 rows into orders (3 in the file; 1 already imported in the last 24 h was skipped).\n");
  });

  it("does not read the dataset back when nothing was replayed", async () => {
    const f = await fixture();
    expect((await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)])).code).toBe(0);
    expect(f.reads).toEqual([]);
  });

  it("falls back to the dataset list's row count when the dataset is over the 1 MiB answer cap", async () => {
    const huge = JSON.stringify({ protocol, name: "orders", location: null, rows: [{ ...datasetRow("row-1"), input: "w".repeat(1_100_000) }] });
    const listing = (rows: number) => JSON.stringify({ protocol, location: null, datasets: [{ name: "orders", rows, updatedAt: null, entries: [] }] });
    const short = await fixture(allReplayed, (path) => ({ raw: path === "/studio/v1/datasets" ? listing(1) : huge }));
    const failed = await short.run(["import", "orders", "--from", await short.file("rows.jsonl", JSONL)]);
    expect(failed.code, failed.stdout).toBe(1);
    expect(short.reads).toEqual(["/studio/v1/datasets/orders", "/studio/v1/datasets"]);
    expect(failed.stdout).toMatch(/--new-import/);
    const full = await fixture(allReplayed, (path) => ({ raw: path === "/studio/v1/datasets" ? listing(3) : huge }));
    const passed = await full.run(["import", "orders", "--from", await full.file("rows.jsonl", JSONL)]);
    expect(passed.code, passed.stdout).toBe(0);
    expect(full.reads).toEqual(["/studio/v1/datasets/orders", "/studio/v1/datasets"]);
  });

  it("exits 1 and says how to check when the dataset cannot be read back", async () => {
    const f = await fixture(allReplayed, () => ({ status: 500, raw: "{}" }));
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code, result.stdout).toBe(1);
    expect(f.reads).toEqual(["/studio/v1/datasets/orders"]);
    expect(result.stdout).toMatch(/omega datasets get orders/);
    expect(result.stdout).toMatch(/--new-import/);
    expect(result.stdout).not.toContain(f.token);
  });
});

describe("omega datasets import: --new-import", () => {
  it("mixes a new id into every row key, prints it, and a resume that passes it sends the same keys", async () => {
    const f = await fixture((index) => index === 1 ? { status: 503, raw: "{}" } : undefined); const path = await f.file("rows.jsonl", JSONL);
    const first = await f.run(["import", "orders", "--from", path, "--new-import"]);
    expect(first.code, first.stdout).toBe(1);
    const match = NEW_IMPORT_ID.exec(first.stderr);
    expect(match, first.stderr).not.toBeNull();
    const id = match![1]!;
    expect(f.seen.map((request) => request.key)).toEqual([1, 2].map((row) => expectedKey("orders", JSONL, row, undefined, id)));
    expect(f.seen[0]!.key).not.toBe(expectedKey("orders", JSONL, 1));
    // The resume command carries the id right after --new-import.
    expect(first.stdout).toContain(`omega datasets import orders --from ${path} --new-import ${id} --server ${f.url} --token-file ${f.tokenFile}\n`);
    const again = await f.run(["import", "orders", "--from", path, "--new-import", id, "--json"]);
    expect(again.code, again.stdout).toBe(0);
    expect(f.seen.slice(2).map((request) => request.key)).toEqual([1, 2, 3].map((row) => expectedKey("orders", JSONL, row, undefined, id)));
    expect(JSON.parse(again.stdout)).toEqual({ dataset: "orders", added: 3, replayed: 0, total: 3, newImport: id });
  });

  it("gives each bare --new-import run its own id", async () => {
    const f = await fixture(); const path = await f.file("rows.jsonl", JSONL);
    const one = await f.run(["import", "orders", "--from", path, "--new-import"]);
    const two = await f.run(["import", "orders", "--from", path, "--new-import"]);
    expect([one.code, two.code]).toEqual([0, 0]);
    expect(NEW_IMPORT_ID.exec(one.stderr)?.[1]).not.toBe(NEW_IMPORT_ID.exec(two.stderr)?.[1]);
    expect(new Set(f.seen.map((request) => request.key)).size).toBe(6);
  });

  it("never takes the dataset name for an id, and refuses a malformed id with exit 2 before any request", async () => {
    const f = await fixture(); const path = await f.file("rows.jsonl", JSONL);
    const named = await f.run(["import", "--new-import", "orders", "--from", path]);
    expect(named.code, named.stdout).toBe(0);
    expect(f.seen.map((request) => request.url)).toEqual([0, 1, 2].map(() => "/studio/v1/datasets/orders/rows"));
    const bad = await f.run(["import", "orders", "--from", path, "--new-import", "not.an.import.id"]);
    expect(bad.code).toBe(2); expect(bad.stdout).toMatch(/--new-import/);
    expect(f.seen.length).toBe(3);
  });
});

// The codes Studio sends (http/body.ts, idempotency/write-keys.ts, datasets/store.ts), each with its own next step,
// as `omega datasets rows` prints them. Only a transport error, a timeout, a 5xx or an in-flight key is worth the
// same command again; a refusal needs a change first.
describe("omega datasets import: a failed row's code and next step", () => {
  it.each([
    ["a 5xx", 502, "{}", "request_failed (HTTP 502)"],
    ["an in-flight key", 409, refusal("idempotency_in_flight"), "idempotency_in_flight (HTTP 409)"]
  ])("after %s says to run the same command again within 24 hours", async (_kind, status, raw, shown) => {
    const f = await fixture((index) => index === 1 ? { status, raw } : undefined);
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(shown);
    expect(result.stdout).toMatch(/run the same command again within 24 hours/);
  });

  it.each([
    ["a full dataset", 409, "invalid_dataset", /10,000 rows/, false],
    ["a refused row", 400, "invalid_request", /row 2\b.*values|values.*row 2\b/, true],
    ["a row over the server's body limit", 413, "body_too_large", /smaller/, true]
  ])("after %s names the code, says what to change instead of re-running, and warns when editing the file changes the keys", async (_kind, status, code, next, edit) => {
    const f = await fixture((index) => index === 1 ? { status, raw: refusal(code) } : undefined);
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`${code} (HTTP ${status})`);
    expect(result.stdout).toMatch(next);
    expect(result.stdout).not.toMatch(/run the same command again/i);
    if (edit) expect(result.stdout).toMatch(/Editing the file changes every row's key/);
  });

  it.each([
    ["no token", "unauthorized", "next: give this server's own token (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile)."],
    ["a token the server does not accept", "invalid_token", "next: give this server's own token, not its sha256 digest (--token-file, OMEGA_DATASETS_TOKEN_FILE or the active profile)."]
  ])("after a 401 for %s names the code and the token to give, without re-running or editing the file", async (_kind, code, next) => {
    const f = await fixture((index) => index === 1 ? { status: 401, raw: refusal(code) } : undefined);
    const result = await f.run(["import", "orders", "--from", await f.file("rows.jsonl", JSONL)]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`${code} (HTTP 401)`);
    expect(result.stdout).toContain(next);
    expect(result.stdout).not.toMatch(/run the same command again/i);
    expect(result.stdout).not.toMatch(/Editing the file changes every row's key/);
  });
});

describe("omega datasets import: CSV", () => {
  const CSV = ["question,context,answer", "\"Who wrote \"\"Hamlet\"\", and when?\",\"Plays, poems, and sonnets\",Shakespeare", "\"two\nlines\",plain,\"a, b\"", "short,,"].join("\r\n") + "\r\n";

  it("parses RFC 4180 quoting and builds input and expected objects from the named columns", async () => {
    const f = await fixture(); const path = await f.file("rows.csv", CSV);
    const result = await f.run(["import", "orders", "--from", path, "--input-keys", "question,context", "--expected-keys", "answer"]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen.map((request) => JSON.parse(request.body))).toEqual([
      { input: { question: "Who wrote \"Hamlet\", and when?", context: "Plays, poems, and sonnets" }, output: { answer: "Shakespeare" } },
      { input: { question: "two\nlines", context: "plain" }, output: { answer: "a, b" } },
      { input: { question: "short", context: "" }, output: { answer: "" } }
    ]);
    expect(f.seen.map((request) => request.key)).toEqual([1, 2, 3].map((row) => expectedKey("orders", CSV, row, ["question,context", "answer"])));
  });

  it("gives the same CSV file other keys when other columns are chosen, so a re-run with new columns is not refused as a key reuse", async () => {
    const f = await fixture(); const path = await f.file("rows.csv", CSV);
    await f.run(["import", "orders", "--from", path, "--input-keys", "question,context", "--expected-keys", "answer"]);
    await f.run(["import", "orders", "--from", path, "--input-keys", "question", "--expected-keys", "answer"]);
    expect(f.seen.length).toBe(6);
    expect(new Set(f.seen.map((request) => request.key)).size).toBe(6);
  });

  it.each([
    ["no --input-keys", ["--expected-keys", "answer"]],
    ["no --expected-keys", ["--input-keys", "question"]],
    ["a key that is not a column", ["--input-keys", "question,nope", "--expected-keys", "answer"]],
    ["a column named for both", ["--input-keys", "question", "--expected-keys", "question"]]
  ])("refuses %s with exit 2 before any request", async (_kind, extra) => {
    const f = await fixture(); const result = await f.run(["import", "orders", "--from", await f.file("rows.csv", CSV), ...extra]);
    expect(result.code).toBe(2); expect(f.seen).toEqual([]);
    expect(result.stdout, "refused by import's own checks").toMatch(/--input-keys|--expected-keys/);
  });

  it("refuses an unterminated quote and a row with the wrong number of fields, naming the row", async () => {
    const f = await fixture(); const args = ["--input-keys", "question", "--expected-keys", "answer"];
    const open = await f.run(["import", "orders", "--from", await f.file("open.csv", "question,answer\n\"never closed,1\n"), ...args]);
    expect(open.code).toBe(2); expect(open.stdout).toMatch(/row 1\b/);
    const wide = await f.run(["import", "orders", "--from", await f.file("wide.csv", "question,answer\nfine,ok\ntoo,many,fields\n"), ...args]);
    expect(wide.code).toBe(2); expect(wide.stdout).toMatch(/row 2\b/);
    expect(f.seen).toEqual([]);
  });
});

describe("omega datasets import: validation before the token is read or any request is made", () => {
  it.each([
    ["a line that is not JSON", `${JSON.stringify({ input: "ok" })}\nnot json\n`, /row 2\b/],
    ["a line that is an array", "[1,2]\n", /row 1\b/],
    ["a row without input", `${JSON.stringify({ input: "ok" })}\n${JSON.stringify({ expected: "x" })}\n`, /row 2\b/],
    ["a row with an unknown field", `${JSON.stringify({ input: "ok", extra: 1 })}\n`, /row 1\b/],
    ["a blank line in the middle", `${JSON.stringify({ input: "ok" })}\n\n${JSON.stringify({ input: "ok" })}\n`, /row 2\b/],
    ["an empty file", "", /no rows/i]
  ])("refuses %s, naming the row, exit 2, no request", async (_kind, text, message) => {
    const f = await fixture(); const result = await f.run(["import", "orders", "--from", await f.file("bad.jsonl", text), "--server", f.url, "--token-file", join(f.dir, "no-such-token")], false);
    expect(result.code).toBe(2); expect(result.stdout).toMatch(message); expect(f.seen).toEqual([]);
    expect(result.stdout, "a file error comes before the token read").not.toMatch(/token/i);
  });

  // Each case points at rows.jsonl, which exists, and names the message it expects, so it fails for its own reason
  // (a missing name check cannot hide behind a missing file).
  it.each([
    ["no --from", ["import", "orders"], /needs --from/],
    ["no dataset name", ["import", "--from", "rows.jsonl"], /takes one dataset name/],
    ["a dataset name with a slash", ["import", "a/b", "--from", "rows.jsonl"], /Invalid dataset name/],
    ["a file that is neither .jsonl nor .csv", ["import", "orders", "--from", "rows.txt"], /\.jsonl or \.csv/],
    ["--input-keys with JSONL", ["import", "orders", "--from", "rows.jsonl", "--input-keys", "a"], /for CSV files/],
    ["--expected-keys with JSONL", ["import", "orders", "--from", "rows.jsonl", "--expected-keys", "a"], /for CSV files/],
    ["a repeated option", ["import", "orders", "--from", "rows.jsonl", "--from", "rows.jsonl"], /Unknown or repeated option/],
    ["a file that does not exist", ["import", "orders", "--from", "no-such-file.jsonl"], /^error: cannot read --from no-such-file\.jsonl: no such file\n$/],
    ["a timeout of 0", ["import", "orders", "--from", "rows.jsonl", "--timeout", "0"], /Invalid --timeout/]
  ])("refuses %s with exit 2", async (_kind, args, message) => {
    const f = await fixture(); await f.file("rows.jsonl", JSONL);
    const result = await f.run(args.map((arg) => /^rows\./.test(arg) ? join(f.dir, arg) : arg), true);
    expect(result.code).toBe(2); expect(f.seen).toEqual([]);
    expect(result.stdout).toMatch(message);
  });

  it("a JSONL row that is not JSON names the file, the row and the column when JSON.parse gives one, and says nothing was sent", async () => {
    const f = await fixture();
    const placed = await f.file("placed.jsonl", `${JSON.stringify({ input: "ok" })}\n{"input": "ok" x}\n`);
    const one = await f.run(["import", "orders", "--from", placed]);
    expect(one.code).toBe(2);
    expect(one.stdout).toBe(`error: ${placed} row 2 is not valid JSON (Expected ',' or '}' after property value at column 16). Nothing was sent. `
      + "Fix that line, then check the whole file with --dry-run.\n");
    const unplaced = await f.file("unplaced.jsonl", `${JSON.stringify({ input: "ok" })}\nnot json\n`);
    const two = await f.run(["import", "orders", "--from", unplaced]);
    expect(two.code).toBe(2);
    expect(two.stdout).toBe(`error: ${unplaced} row 2 is not valid JSON (Unexpected character). Nothing was sent. Fix that line, then check the whole file with --dry-run.\n`);
    expect(f.seen).toEqual([]);
  });

  it("refuses more than 10000 rows and a file over 50 MiB, before any request", async () => {
    const f = await fixture();
    const many = await f.file("many.jsonl", `${JSON.stringify({ input: "x" })}\n`.repeat(10_001));
    const rows = await f.run(["import", "orders", "--from", many]);
    expect(rows.code).toBe(2); expect(rows.stdout).toMatch(/10,?000 rows/);
    const huge = await f.file("huge.jsonl", `${JSON.stringify({ input: "x" })}\n`); await truncate(huge, 50 * 1024 * 1024 + 1);
    const size = await f.run(["import", "orders", "--from", huge]);
    expect(size.code).toBe(2); expect(size.stdout).toMatch(/50 MiB/);
    expect(f.seen).toEqual([]);
  });

  it("refuses a row whose request body is over the server's 200000 byte limit, naming the row", async () => {
    const f = await fixture();
    const text = `${JSON.stringify({ input: "ok" })}\n${JSON.stringify({ input: "w".repeat(200_001) })}\n`;
    const result = await f.run(["import", "orders", "--from", await f.file("big.jsonl", text)]);
    expect(result.code).toBe(2); expect(result.stdout).toMatch(/row 2\b/); expect(result.stdout).toMatch(/200,?000/);
    expect(f.seen).toEqual([]);
  });

  it("refuses a file whose rows fail late before sending the early rows (the whole file is checked first)", async () => {
    const f = await fixture(); const text = `${JSONL}${JSON.stringify({ nope: true })}\n`;
    const result = await f.run(["import", "orders", "--from", await f.file("late.jsonl", text)]);
    expect(result.code).toBe(2); expect(f.seen).toEqual([]);
    expect(result.stdout).toMatch(/row 4\b/);
  });
});

describe("omega datasets import: output safety and help", () => {
  it("masks the bearer and escapes control characters in every line it prints", async () => {
    const f = await fixture((index) => index === 0 ? { status: 500, raw: "{}" } : undefined);
    // The token is part of the file's name, so the resume command would spell it: it must show as [redacted].
    const path = await f.file(`${f.token}\u001b[31m.jsonl`, JSONL);
    const result = await f.run(["import", "orders", "--from", path]);
    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).not.toContain(f.token); expect(result.stdout + result.stderr).not.toMatch(/\u001b/);
    expect(result.stdout).toContain(`${f.dir}/[redacted]\\x1b[31m.jsonl'`);
  });

  it("lists import in the usage, says the keys make a re-run safe within 24 hours, and prints help without a request", async () => {
    expect(DATASETS_COMMAND_USAGE).toEqual(expect.arrayContaining([expect.stringMatching(/^omega datasets import <name> --from <file\.jsonl\|file\.json\|file\.csv>/)]));
    expect(DATASETS_COMMAND_USAGE.some((line) => /^omega datasets import .*\[--new-import \[<id>\]\]/.test(line))).toBe(true);
    const f = await fixture(); const result = await f.run(["--help"], false);
    expect(result.stdout).toMatch(/omega datasets import <name> --from/);
    expect(result.stdout).toMatch(/Re-running the same .*import.* within 24 hours is safe/i);
    expect(result.stdout).toMatch(/--new-import/);
    expect(f.seen).toEqual([]);
  });

  it("prints the rows help beside the import help", async () => {
    const f = await fixture(); const result = await f.run(["--help"], false);
    expect(result.code).toBe(0);
    // ROWS_HELP (datasets-command.ts): the @file limit, the --expected null, the key repeat and add-run's superstep.
    expect(result.stdout).toMatch(/--input and --expected take JSON or @file \(a regular file of at most 1 MiB\)/);
    expect(result.stdout).toMatch(/repeat with --idempotency-key <key> to add the row at most once/);
    expect(result.stdout).toMatch(/add-run keeps the step the preview shows/);
    expect(result.stdout).toMatch(/Re-running the same .*import/i);
  });
});
