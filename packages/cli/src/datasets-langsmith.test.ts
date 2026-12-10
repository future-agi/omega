import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { datasetsCommand } from "./datasets-command.js";
import { DATASETS_IMPORT_HELP, DATASETS_IMPORT_USAGE } from "./datasets-import.js";
import { jsonErrorReason, jsonErrorSpot } from "./datasets-langsmith.js";
import { sourcesOf } from "./help-option-sources.js";

// `omega datasets import <name> --from <file> --format langsmith` reads a LangSmith dataset export (JSONL, or one JSON array,
// of synthetic examples shaped { inputs, outputs, metadata, id, split, created_at, source_run_id }) and sends each example
// through the same row route as the generic import: POST /studio/v1/datasets/{name}/rows with { input, output?, split? }.
// The stub server below stands in for Studio; no network is used.
const protocol = "studio-datasets/1";
interface Seen { url: string; authorization: string | undefined; key: string | undefined; body: string }
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "omega-datasets-langsmith-")); directories.push(dir);
  const token = randomBytes(32).toString("base64url"), tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const one = (name: string) => Object.hasOwn(req.headers, name) ? String(req.headers[name]) : undefined;
      const index = seen.push({ url: req.url ?? "", authorization: one("authorization"), key: one("idempotency-key"), body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ protocol, dataset: decodeURIComponent((req.url ?? "").split("/")[4] ?? ""), row: { id: `row-${index}`, input: {}, output: null, source: null, createdAt: null }, rows: index }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const file = async (name: string, text: string) => { const path = join(dir, name); await writeFile(path, text); return path; };
  const run = async (args: readonly string[]) => {
    let stdout = "", stderr = "";
    const code = await datasetsCommand([...args, "--server", url, "--token-file", tokenFile], { stdout: (chunk: string) => { stdout += chunk; }, stderr: (chunk: string) => { stderr += chunk; } } as never);
    return { code, stdout, stderr };
  };
  return { token, seen, file, run, url, tokenFile };
}
const lines = (...rows: unknown[]) => rows.map((row) => typeof row === "string" ? row : JSON.stringify(row)).join("\n") + "\n";
const bodies = (seen: readonly Seen[]) => seen.map((request) => JSON.parse(request.body));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const lastJson = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1)!);

const EXPORT = lines(
  { id: "00000000-0000-4000-8000-000000000001", inputs: { question: "synthetic question one" }, outputs: { answer: "synthetic answer one" }, metadata: { topic: "fake" }, split: "train", created_at: "2024-01-01T00:00:00Z", source_run_id: "00000000-0000-4000-8000-0000000000a1" },
  { inputs: { a: 1, b: 2 }, outputs: { c: 3, d: 4 } },
  { inputs: { question: "no expected output" }, outputs: null },
  { inputs: { question: "outputs missing" } }
);

describe("omega datasets import --format langsmith: mapping", () => {
  it("lists --format langsmith and --keep-input-object in the import usage line", () => {
    expect(DATASETS_IMPORT_USAGE).toContain("--format langsmith");
    expect(DATASETS_IMPORT_USAGE).toContain("--keep-input-object");
  });

  it("decides the unwrap per file: every row keeps the object when the keys differ, and one same key on every example becomes its value", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen.map((request) => request.url)).toEqual([0, 1, 2, 3].map(() => "/studio/v1/datasets/orders/rows"));
    expect(bodies(f.seen)).toEqual([
      { input: { question: "synthetic question one" }, output: { answer: "synthetic answer one" }, split: "train" },
      { input: { a: 1, b: 2 }, output: { c: 3, d: 4 } },
      { input: { question: "no expected output" } },
      { input: { question: "outputs missing" } }
    ]);
    expect(result.stdout).toContain("Imported 4 rows into orders (4 in the file).\n");
    const g = await fixture();
    const same = await g.file("same.jsonl", lines(
      { inputs: { question: "q one" }, outputs: { answer: "a one" } }, { inputs: { question: "q two" }, outputs: null }, { inputs: { question: "q three" }, outputs: { answer: "a three" } }));
    expect((await g.run(["import", "orders", "--from", same, "--format", "langsmith"])).code).toBe(0);
    expect(bodies(g.seen)).toEqual([{ input: "q one", output: "a one" }, { input: "q two" }, { input: "q three", output: "a three" }]);
  });

  it("unwraps a single-key inputs only when every example has that same single key", async () => {
    const f = await fixture();
    const optional = await f.file("optional.jsonl", lines({ inputs: { question: "q-one" } }, { inputs: { question: "q-two", context: "c-two" } }));
    expect((await f.run(["import", "orders", "--from", optional, "--format", "langsmith"])).code).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: { question: "q-one" } }, { input: { question: "q-two", context: "c-two" } }]);
    const g = await fixture();
    const renamed = await g.file("renamed.jsonl", lines({ inputs: { q: "x" } }, { inputs: { p: "y" } }));
    expect((await g.run(["import", "orders", "--from", renamed, "--format", "langsmith"])).code).toBe(0);
    expect(bodies(g.seen)).toEqual([{ input: { q: "x" } }, { input: { p: "y" } }]);
  });

  it("decides the outputs on their own, over the examples that have outputs", async () => {
    const f = await fixture();
    const path = await f.file("export.jsonl", lines(
      { inputs: { q: "one", c: "ctx" }, outputs: { answer: "a1" } }, { inputs: { q: "two" }, outputs: null }, { inputs: { q: "three" } }, { inputs: { q: "four" }, outputs: { answer: "a4" } }));
    expect((await f.run(["import", "orders", "--from", path, "--format", "langsmith"])).code).toBe(0);
    expect(bodies(f.seen)).toEqual([
      { input: { q: "one", c: "ctx" }, output: "a1" }, { input: { q: "two" } }, { input: { q: "three" } }, { input: { q: "four" }, output: "a4" }
    ]);
    const g = await fixture();
    const differ = await g.file("differ.jsonl", lines({ inputs: { q: "1" }, outputs: { answer: "a" } }, { inputs: { q: "2" }, outputs: { answer: "b", sources: ["s"] } }));
    expect((await g.run(["import", "orders", "--from", differ, "--format", "langsmith"])).code).toBe(0);
    expect(bodies(g.seen)).toEqual([{ input: "1", output: { answer: "a" } }, { input: "2", output: { answer: "b", sources: ["s"] } }]);
  });

  it("maps an empty outputs object to no expected output", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", lines({ inputs: { q: "x" }, outputs: {} }, { inputs: { q: "y" }, outputs: { answer: "z" } }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: "x" }, { input: "y", output: "z" }]);
    expect(lastJson(result.stdout).mapping).toEqual({ inputs: { rule: "unwrapped", key: "q", examples: 2 }, outputs: { rule: "unwrapped", key: "answer", examples: 1 } });
  });

  it("prints the mapping it decided, and gives it in --json", async () => {
    const text = lines({ inputs: { question: "q1" }, outputs: { answer: "a1" } }, { inputs: { question: "q2" }, outputs: { label: "l2" } });
    const f = await fixture(); const path = await f.file("export.jsonl", text);
    const human = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(human.code, human.stdout).toBe(0);
    expect(human.stdout).toContain(`inputs: took "question" from 2 of 2 rows · outputs: kept as objects (keys differ) on 2 of 2\n`);
    const json = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    expect(lastJson(json.stdout).mapping).toEqual({ inputs: { rule: "unwrapped", key: "question", examples: 2 }, outputs: { rule: "objects", reason: "keys differ", examples: 2 } });
    const kept = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--keep-input-object", "--json"]);
    expect(lastJson(kept.stdout).mapping.inputs).toEqual({ rule: "objects", reason: "--keep-input-object", examples: 2 });
    const h = await fixture(); const bare = await h.file("bare.jsonl", lines({ inputs: { a: 1, b: 2 } }));
    const none = await h.run(["import", "orders", "--from", bare, "--format", "langsmith"]);
    expect(none.stdout).toContain(`inputs: kept as objects (not one key on every example) on 1 of 1 row · outputs: none (no row had outputs)\n`);
  });

  it("keeps the whole inputs object for a single-key inputs with --keep-input-object", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", lines({ inputs: { question: "synthetic q" }, outputs: { answer: "synthetic a" } }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--keep-input-object"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: { question: "synthetic q" }, output: "synthetic a" }]);
  });

  it("reads split, a one-item splits list and metadata.dataset_split as the row's split", async () => {
    const f = await fixture();
    const path = await f.file("export.jsonl", lines(
      { inputs: { q: "one" }, split: "test" }, { inputs: { q: "two" }, splits: ["dev"] }, { inputs: { q: "three" }, metadata: { dataset_split: ["validation"] } }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen).map((body) => body.split)).toEqual(["test", "dev", "validation"]);
  });

  it("gives an example in several splits its first split and counts the others, never refusing", async () => {
    const f = await fixture();
    const path = await f.file("export.jsonl", lines(
      { inputs: { q: "1" }, splits: ["train", "test"] }, { inputs: { q: "2" }, split: "dev", splits: ["eval"] },
      { inputs: { q: "3" }, split: "dev", metadata: { dataset_split: ["holdout"] } }, { inputs: { q: "4" }, splits: ["train"] }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen).map((body) => body.split)).toEqual(["train", "dev", "dev", "train"]);
    expect(result.stdout).toContain("splits: other splits not carried on 3 rows (each kept its first split).\n");
    const json = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    expect(lastJson(json.stdout)).toMatchObject({ otherSplitsNotCarried: 3, baseSplitNotCarried: 0 });
  });

  it("sends LangSmith's default split base as no split, and counts it", async () => {
    const f = await fixture();
    const path = await f.file("export.jsonl", lines(
      { inputs: { q: "1" }, metadata: { dataset_split: ["base"] } }, { inputs: { q: "2" }, split: "base" }, { inputs: { q: "3" }, metadata: { dataset_split: ["base", "train"] } }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: "1" }, { input: "2" }, { input: "3", split: "train" }]);
    expect(result.stdout).toContain("splits: default split \"base\" not carried on 3 rows (sent with no split).\n");
    const json = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    expect(lastJson(json.stdout)).toMatchObject({ otherSplitsNotCarried: 0, baseSplitNotCarried: 3, notCarried: [], notCarriedMore: 0 });
  });

  it("names each field it did not carry, with the number of examples, and never a value", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain("dropped: LangSmith id on 1 row (Studio rows get their own id), metadata.topic on 1 row, created_at on 1 row, source_run_id on 1 row\n");
    expect(result.stdout).not.toContain("synthetic");
    expect(result.stdout).not.toContain("00000000-0000-4000");
    const json = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    const last = lastJson(json.stdout);
    expect(last.notCarried).toEqual([
      { field: "id", examples: 1 }, { field: "metadata.topic", examples: 1 }, { field: "created_at", examples: 1 }, { field: "source_run_id", examples: 1 }
    ]);
    expect(last.notCarriedMore).toBe(0);
  });

  it("names dataset_id, modified_at, runs, attachments and unknown fields, and skips null fields and a metadata holding only dataset_split", async () => {
    const f = await fixture();
    // CRLF line ends, as an export written on Windows has.
    const text = [
      { inputs: { q: "1" }, id: null, source_run_id: null, dataset_id: "fake-dataset", modified_at: "2024-01-02T00:00:00Z", runs: [], attachments: { file: "fake" }, metadata: { dataset_split: ["train"] } },
      { inputs: { q: "2" }, dataset_id: "fake-dataset", custom_field: "SYNTHETIC-SECRET-VALUE", metadata: { dataset_split: ["train"], note: "SYNTHETIC-SECRET-VALUE", empty: null } }
    ].map((row) => JSON.stringify(row)).join("\r\n") + "\r\n";
    const path = await f.file("export.jsonl", text);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: "1", split: "train" }, { input: "2", split: "train" }]);
    expect(result.stdout).toContain("dropped: dataset_id on 2 rows, modified_at on 1 row, runs on 1 row, attachments on 1 row, custom_field on 1 row, metadata.note on 1 row, and the key name \"q\" (keep it with --keep-input-object)\n");
    expect(result.stdout).not.toContain("SYNTHETIC-SECRET-VALUE");
    expect(result.stdout).not.toContain("fake-dataset");
    const json = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    expect(lastJson(json.stdout).notCarried).toEqual([
      { field: "dataset_id", examples: 2 }, { field: "modified_at", examples: 1 }, { field: "runs", examples: 1 },
      { field: "attachments", examples: 1 }, { field: "custom_field", examples: 1 }, { field: "metadata.note", examples: 1 }
    ]);
  });

  it("names at most 20 fields, then +N more", async () => {
    const example: Record<string, unknown> = { inputs: { q: "x" } };
    for (let index = 1; index <= 25; index++) example[`field_${String(index).padStart(2, "0")}`] = "fake";
    const f = await fixture(); const path = await f.file("export.jsonl", lines(example));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain("dropped: field_01 on 1 row, ");
    expect(result.stdout).toContain("field_20 on 1 row, +5 more, and the key name \"q\" (keep it with --keep-input-object)\n");
    expect(result.stdout).not.toContain("field_21");
    const json = await (await fixture()).run(["import", "orders", "--from", path, "--format", "langsmith", "--json"]);
    const last = lastJson(json.stdout);
    expect(last.notCarried).toHaveLength(20);
    expect(last.notCarried[19]).toEqual({ field: "field_20", examples: 1 });
    expect(last.notCarriedMore).toBe(5);
  });

  it("reads one JSON array of examples from a .json file", async () => {
    const f = await fixture();
    const path = await f.file("export.json", JSON.stringify([{ inputs: { q: "array one" }, outputs: { a: "array answer" } }, { inputs: { q: "array two" }, outputs: null }]));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: "array one", output: "array answer" }, { input: "array two" }]);
    expect(result.stdout).toContain("inputs: took \"q\" from 2 of 2 rows · outputs: took \"a\" from 1 of 2 (row 2 had none)\n");
  });

  it("gives each row the same key on a repeat and another key when --keep-input-object changes the body", async () => {
    const text = lines({ inputs: { q: "key one" } }, { inputs: { q: "key two" } });
    const f = await fixture(); const path = await f.file("export.jsonl", text);
    await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--keep-input-object"]);
    expect(f.seen[0]!.key).toBeDefined();
    expect(f.seen.slice(0, 2).map((request) => request.key)).toEqual(f.seen.slice(2, 4).map((request) => request.key));
    expect(f.seen[4]!.key).not.toBe(f.seen[0]!.key);
    expect(f.seen[0]!.key).not.toBe(`omega-import-${sha(`orders\n${sha(text)}\n1`)}`);
  });

  it("--new-import with --format langsmith: the key covers both, and --json gives the new import and the mapping", async () => {
    const text = lines({ inputs: { q: "fresh one" } });
    const f = await fixture(); const path = await f.file("export.jsonl", text);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--new-import", "--json"]);
    expect(result.code, result.stdout).toBe(0);
    const last = lastJson(result.stdout);
    expect(typeof last.newImport).toBe("string");
    expect(f.seen[0]!.key).toBe(`omega-import-${sha(`orders\n${sha(text)}\nlangsmith\nkeep-input-object false\nnew-import ${last.newImport}\n1`)}`);
    expect(last.mapping).toEqual({ inputs: { rule: "unwrapped", key: "q", examples: 1 }, outputs: { rule: "none", examples: 0 } });
  });

  it("never prints the bearer", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.stdout + result.stderr).not.toContain(f.token);
    expect(f.seen.length).toBeGreaterThan(0);
  });
});

// UX walk 1 (2.14-2.17): a LangSmith file whose outputs are on some examples only, every example with an id.
const PARTIAL = lines(
  { id: "00000000-0000-4000-8000-000000000011", inputs: { question: "synthetic q one" }, outputs: { answer: "synthetic a one" }, split: "train" },
  { id: "00000000-0000-4000-8000-000000000012", inputs: { question: "synthetic q two" }, outputs: { answer: "synthetic a two" }, split: "test" },
  { id: "00000000-0000-4000-8000-000000000013", inputs: { question: "synthetic q three" }, outputs: null }
);
const PARTIAL_NOTES = [
  "inputs:  unwrapped key \"question\" (3 of 3 examples)",
  "outputs: unwrapped key \"answer\"   (2 of 3 examples; 1 had no outputs)",
  "note: the inputs key \"question\" is not stored, so datasets export --format langsmith cannot write it back; import with --keep-input-object to keep it.",
  "dropped: id (3 examples) — a Studio dataset row has no field for it"
];

describe("omega datasets import --format langsmith: the summary a person reads", () => {
  it("a real import prints four lines (UX walk 2): the count, the keys taken, what was dropped, and See it with the same connection flags", async () => {
    const f = await fixture(); const path = await f.file("partial.jsonl", PARTIAL);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toBe([
      "Imported 3 rows into orders (3 in the file).",
      "inputs: took \"question\" from 3 of 3 rows · outputs: took \"answer\" from 2 of 3 (row 3 had none)",
      "dropped: LangSmith id on 3 rows (Studio rows get their own id), and the key name \"question\" (keep it with --keep-input-object)",
      `See it: omega datasets get orders --server ${f.url} --token-file ${f.tokenFile}`,
      ""
    ].join("\n"));
    expect(result.stdout).not.toContain("already imported");
  });

  it("a real import's mapping goes onto two lines when one would pass 120 characters", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain("\ninputs: kept as objects (not one key on every example) on 4 of 4 rows\n"
      + "outputs: kept as objects (not one key on every example) on 2 of 4 (rows 3 and 4 had none)\n");
  });

  it("says Imported 1 row for one example", async () => {
    const g = await fixture(); const one = await g.file("one.jsonl", lines({ inputs: { q: "only" } }));
    const result = await g.run(["import", "orders", "--from", one, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain("Imported 1 row into orders (1 in the file).\n");
  });

  it("prints no inputs key note when --keep-input-object kept the objects", async () => {
    const f = await fixture(); const path = await f.file("partial.jsonl", PARTIAL);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--keep-input-object"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain("inputs: kept as objects (--keep-input-object) on 3 of 3 rows · outputs: took \"answer\" from 2 of 3 (row 3 had none)\n");
    expect(result.stdout).toContain("dropped: LangSmith id on 3 rows (Studio rows get their own id)\n");
    expect(result.stdout).not.toContain("note:");
    expect(result.stdout).not.toContain("key name");
  });

  it("--dry-run previews each row as readable fields, not raw JSON", async () => {
    const f = await fixture(); const path = await f.file("partial.jsonl", PARTIAL);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--dry-run"]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen).toEqual([]);
    expect(result.stdout).toBe([
      "orders: 3 rows checked and valid; dry run, nothing was sent.",
      "row 1  input \"synthetic q one\"  output \"synthetic a one\"  split train",
      "row 2  input \"synthetic q two\"  output \"synthetic a two\"  split test",
      "row 3  input \"synthetic q three\"  no output",
      ...PARTIAL_NOTES,
      ""
    ].join("\n"));
  });

  it("re-importing Omega's own --format langsmith export prints no inputs key note: the key input is the export's own wrapper", async () => {
    const f = await fixture();
    const path = await f.file("back.jsonl", lines(
      { inputs: { input: "synthetic q one" }, outputs: { output: "synthetic a one" }, split: "train", metadata: { omega: { dataset: "Sample_1", rowId: "row-1" } } },
      { inputs: { input: "synthetic q two" }, outputs: null, metadata: { omega: { dataset: "Sample_1", rowId: "row-2" } } }
    ));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: "synthetic q one", output: "synthetic a one", split: "train" }, { input: "synthetic q two" }]);
    expect(result.stdout).toBe([
      "Imported 2 rows into orders (2 in the file).",
      "inputs: took \"input\" from 2 of 2 rows · outputs: took \"output\" from 1 of 2 (row 2 had none)",
      "dropped: metadata.omega on 2 rows",
      `See it: omega datasets get orders --server ${f.url} --token-file ${f.tokenFile}`,
      ""
    ].join("\n"));
  });

  it("cuts a long previewed value to its first 100 characters and an ellipsis", async () => {
    const f = await fixture(); const path = await f.file("long.jsonl", lines({ inputs: { q: "w".repeat(300) } }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--dry-run"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain(`row 1  input "${"w".repeat(99)}…  no output\n`);
  });
});

describe("omega datasets import: file read and parse errors name the file (UX walk 1, 2.18 and 2.19)", () => {
  it("a --from file that does not exist: names the path and says no such file", async () => {
    const f = await fixture(); const path = await f.file("here.jsonl", "");
    const missing = join(path, "..", "nope.jsonl");
    const result = await f.run(["import", "orders", "--from", missing, "--format", "langsmith"]);
    expect(result.code).toBe(2); expect(f.seen).toEqual([]);
    expect(result.stdout).toBe(`error: cannot read --from ${missing}: no such file\n`);
  });

  it("a --from that is a directory: names the path and says not a regular file", async () => {
    const f = await fixture(); const path = await f.file("here.jsonl", "");
    const dirFile = join(path, "..", "dir.jsonl");
    await mkdir(dirFile);
    const result = await f.run(["import", "orders", "--from", dirFile, "--format", "langsmith"]);
    expect(result.code).toBe(2); expect(f.seen).toEqual([]);
    expect(result.stdout).toBe(`error: cannot read --from ${dirFile}: not a regular file\n`);
  });

  it("a .jsonl line that is not JSON: the file, the line, the parser's reason, the column, that nothing was sent and the fix, never the text", async () => {
    const f = await fixture();
    const path = await f.file("ls-bad.jsonl", lines({ inputs: { q: "ok" } }, "{\"inputs\": {\"q\": \"ok\"} SYNTHETIC-SECRET-VALUE}"));
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code).toBe(2); expect(f.seen).toEqual([]);
    expect(result.stdout).toBe(`error: ${path} line 2 is not valid JSON (Expected ',' or '}' after property value at column 24). Nothing was sent. `
      + "Fix that line, then check the whole file with --dry-run.\n");
  });

  it("a .json file that is not JSON: the file, the line, the reason and the column where JSON.parse names a position, else the file and a fixed reason", async () => {
    const f = await fixture();
    const placed = await f.file("placed.json", "[\n{\"inputs\": {\"q\": \"ok\"} SYNTHETIC-SECRET-VALUE}\n]");
    const one = await f.run(["import", "orders", "--from", placed, "--format", "langsmith"]);
    expect(one.code).toBe(2);
    expect(one.stdout).toBe(`error: ${placed} line 2 is not valid JSON (Expected ',' or '}' after property value at column 24). Nothing was sent. `
      + "Fix that line, then check the whole file with --dry-run.\n");
    const unplaced = await f.file("unplaced.json", "[{\"inputs\": SYNTHETIC-SECRET-VALUE");
    const two = await f.run(["import", "orders", "--from", unplaced, "--format", "langsmith"]);
    expect(two.code).toBe(2);
    expect(two.stdout).toBe(`error: ${unplaced} is not valid JSON (Unexpected character). Nothing was sent. Fix the file, then check it with --dry-run.\n`);
    expect(one.stdout + two.stdout).not.toContain("SYNTHETIC-SECRET-VALUE");
    expect(f.seen).toEqual([]);
  });

  it("jsonErrorReason shows JSON.parse's own reason only from a fixed list, and never text the message quotes", () => {
    expect(jsonErrorReason(new SyntaxError("Expected ',' or '}' after property value in JSON at position 8 (line 1 column 9)"))).toBe("Expected ',' or '}' after property value");
    expect(jsonErrorReason(new SyntaxError("Expected property name or '}' in JSON at position 1"))).toBe("Expected property name or '}'");
    expect(jsonErrorReason(new SyntaxError("Unexpected end of JSON input"))).toBe("Unexpected end of JSON input");
    expect(jsonErrorReason(new SyntaxError("Unexpected non-whitespace character after JSON at position 2"))).toBe("Unexpected non-whitespace character after JSON");
    expect(jsonErrorReason(new SyntaxError("Unexpected token 'S', \"SYNTHETIC-SECRET-VALUE\" is not valid JSON"))).toBe("Unexpected character");
    expect(jsonErrorReason(new SyntaxError("SYNTHETIC-SECRET-VALUE in JSON at position 3"))).toBeUndefined();
    expect(jsonErrorReason("Unterminated string")).toBeUndefined();
  });

  it("jsonErrorSpot reads only the position from JSON.parse's message, and gives up when there is none", () => {
    expect(jsonErrorSpot("{\"a\": 1 x}", new SyntaxError("Expected ',' or '}' after property value in JSON at position 8 (line 1 column 9)"))).toEqual({ line: 1, column: 9 });
    expect(jsonErrorSpot("[\n  {\"a\": 1 x}\n]", new SyntaxError("Expected ',' or '}' after property value in JSON at position 12"))).toEqual({ line: 2, column: 11 });
    expect(jsonErrorSpot("not json", new SyntaxError("Unexpected token 'o', \"not json\" is not valid JSON"))).toBeUndefined();
    expect(jsonErrorSpot("{", new SyntaxError("Unexpected end of JSON input"))).toBeUndefined();
    expect(jsonErrorSpot("{}", "at position 1")).toBeUndefined();
    expect(jsonErrorSpot("{}", new SyntaxError("in JSON at position 99"))).toBeUndefined();
  });
});

describe("omega datasets import --format langsmith: --dry-run", () => {
  it("sends nothing and prints the mapped preview", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--dry-run", "--json"]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen).toEqual([]);
    const printed = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    expect(printed).toMatchObject({ dataset: "orders", total: 4, dryRun: true, format: "langsmith" });
    expect(printed.preview[0]).toEqual({ input: { question: "synthetic question one" }, output: { answer: "synthetic answer one" }, split: "train" });
    expect(printed.notCarried).toEqual([
      { field: "id", examples: 1 }, { field: "metadata.topic", examples: 1 }, { field: "created_at", examples: 1 }, { field: "source_run_id", examples: 1 }
    ]);
    expect(printed.mapping).toEqual({ inputs: { rule: "objects", reason: "not one key on every example", examples: 4 }, outputs: { rule: "objects", reason: "not one key on every example", examples: 2 } });
  });

  it("prints a human line for the count without sending anything", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--dry-run"]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen).toEqual([]);
    expect(result.stdout).toMatch(/4 rows checked and valid; dry run, nothing was sent/);
  });

  it("--dry-run prints each mapped row, the mapping and the not-carried line", async () => {
    const f = await fixture(); const path = await f.file("export.jsonl", EXPORT);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", "--dry-run"]);
    expect(result.code, result.stdout).toBe(0);
    expect(f.seen).toEqual([]);
    expect(result.stdout).toBe([
      "orders: 4 rows checked and valid; dry run, nothing was sent.",
      "row 1  input {\"question\":\"synthetic question one\"}  output {\"answer\":\"synthetic answer one\"}  split train",
      "row 2  input {\"a\":1,\"b\":2}  output {\"c\":3,\"d\":4}",
      "row 3  input {\"question\":\"no expected output\"}  no output",
      "inputs:  kept as objects: not one key on every example (4 of 4 examples)",
      "outputs: kept as objects: not one key on every example (2 of 4 examples; 2 had no outputs)",
      "dropped: id (1 example), metadata.topic (1 example), created_at (1 example), source_run_id (1 example) — a Studio dataset row has no field for them",
      ""
    ].join("\n"));
  });
});

describe("omega datasets import --format langsmith: refusals (exit 2, nothing sent, no value printed)", () => {
  const refuse = async (name: string, text: string, expected: RegExp, extra: readonly string[] = []) => {
    const f = await fixture(); const path = await f.file(name, text);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith", ...extra]);
    expect(result.code, result.stdout).toBe(2);
    expect(f.seen).toEqual([]);
    expect(result.stdout).toMatch(expected);
    expect(result.stdout).not.toContain("SYNTHETIC-SECRET-VALUE");
    expect(result.stdout + result.stderr).not.toContain(f.token);
  };

  it("a line that is not a JSON object, by line number", () => refuse("e.jsonl", lines({ inputs: { q: "ok" } }, "[\"SYNTHETIC-SECRET-VALUE\"]"), /line 2\b/));
  it("a line that is not JSON, by line number", () => refuse("e.jsonl", lines({ inputs: { q: "ok" } }, { inputs: { q: "ok" } }, "{SYNTHETIC-SECRET-VALUE"), /line 3\b/));
  it("an inputs that is not an object, by line number", () => refuse("e.jsonl", lines({ inputs: { q: "ok" } }, { inputs: "SYNTHETIC-SECRET-VALUE" }), /line 2\b.*inputs/));
  it("a missing inputs, by line number", () => refuse("e.jsonl", lines({ outputs: { a: "SYNTHETIC-SECRET-VALUE" } }), /line 1\b.*inputs/));
  it("an outputs that is neither an object nor null, by line number", () => refuse("e.jsonl", lines({ inputs: { q: "ok" }, outputs: "SYNTHETIC-SECRET-VALUE" }), /line 1\b.*outputs/));
  it("a split the dataset cannot hold, by line number", () => refuse("e.jsonl", lines({ inputs: { q: "ok" }, split: "not a valid split!" }), /line 1\b.*split/));
  it("an array element that is not an object, by element number", () => refuse("e.json", JSON.stringify([{ inputs: { q: "ok" } }, "SYNTHETIC-SECRET-VALUE"]), /element 2\b/));
  it("a LangSmith line over the request body limit, by line number", () =>
    refuse("e.jsonl", lines({ inputs: { q: "ok" } }, { inputs: { q: "w".repeat(200_001) } }), /line 2 makes a request body over the server's 200,000 bytes/));
  it("an array element over the request body limit, by element number", () =>
    refuse("e.json", JSON.stringify([{ inputs: { q: "ok" } }, { inputs: { q: "w".repeat(200_001) } }]), /element 2 makes a request body over the server's 200,000 bytes/));
  it("a .json export: a BOM-prefixed array imports with its mapping; invalid JSON, an empty array, an element with no inputs and over 10,000 elements are refused", async () => {
    const f = await fixture(); const bom = await f.file("bom.json", `﻿${JSON.stringify([{ inputs: { q: "bom one" } }, { inputs: { q: "bom two" } }])}`);
    const imported = await f.run(["import", "orders", "--from", bom, "--format", "langsmith"]);
    expect(imported.code, imported.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: "bom one" }, { input: "bom two" }]);
    expect(imported.stdout).toContain(`inputs: took "q" from 2 of 2 rows · outputs: none (no row had outputs)\n`);
    await refuse("e.json", "[{\"inputs\": SYNTHETIC-SECRET-VALUE", /e\.json is not valid JSON \(Unexpected character\)\. Nothing was sent\. Fix the file, then check it with --dry-run\./);
    await refuse("e.json", "[]", /no rows/);
    await refuse("e.json", JSON.stringify([{ inputs: { q: "ok" } }, { outputs: { a: "SYNTHETIC-SECRET-VALUE" } }]), /element 2\b.*inputs/);
    await refuse("e.json", JSON.stringify(Array.from({ length: 10_001 }, () => ({ inputs: { q: "x" } }))), /10,000 rows/);
  });
  it("a .json file that is not an array", () => refuse("e.json", JSON.stringify({ inputs: { q: "SYNTHETIC-SECRET-VALUE" } }), /array/));
  it("a file with no examples", () => refuse("e.jsonl", "", /no rows/));
  it("--input-keys beside --format langsmith", () => refuse("e.jsonl", lines({ inputs: { q: "ok" } }), /--format langsmith.*--input-keys/, ["--input-keys", "q"]));
  it("--expected-keys beside --format langsmith", () => refuse("e.jsonl", lines({ inputs: { q: "ok" } }), /--format langsmith.*--expected-keys/, ["--expected-keys", "a"]));
  it("a CSV file", () => refuse("e.csv", "inputs.q\nok\n", /--format langsmith.*(JSONL|\.json)/));
  it("a file over the import size limit", async () => {
    const f = await fixture(); const path = await f.file("e.jsonl", "");
    const { truncate } = await import("node:fs/promises"); await truncate(path, 50 * 1024 * 1024 + 1);
    const result = await f.run(["import", "orders", "--from", path, "--format", "langsmith"]);
    expect(result.code).toBe(2); expect(result.stdout).toMatch(/over 50 MiB/); expect(f.seen).toEqual([]);
  });
  it("a --format that is not langsmith on an import", async () => {
    const f = await fixture(); const path = await f.file("e.jsonl", lines({ input: "x" }));
    const result = await f.run(["import", "orders", "--from", path, "--format", "csv"]);
    expect(result.code).toBe(2); expect(result.stdout).toMatch(/--format.*langsmith/); expect(f.seen).toEqual([]);
  });
  it("--keep-input-object without --format langsmith", async () => {
    const f = await fixture(); const path = await f.file("e.jsonl", lines({ input: "x" }));
    const result = await f.run(["import", "orders", "--from", path, "--keep-input-object"]);
    expect(result.code).toBe(2); expect(result.stdout).toMatch(/--keep-input-object.*--format langsmith/); expect(f.seen).toEqual([]);
  });
});

describe("omega datasets import --format langsmith: usage and help", () => {
  it("the --from usage, its error and its help row name .jsonl, .json and .csv, and which format takes which", async () => {
    expect(DATASETS_IMPORT_USAGE).toContain("--from <file.jsonl|file.json|file.csv>");
    const row = sourcesOf("datasets", "--from")[0]?.authored ?? "";
    expect(row).toContain("without --format, a .jsonl file");
    expect(row).toContain("with --format langsmith, a .jsonl file of LangSmith examples or a .json file holding one array of them");
    const f = await fixture();
    const missing = await f.run(["import", "orders"]);
    expect(missing.code).toBe(2); expect(missing.stdout).toContain("needs --from <file.jsonl|file.json|file.csv>");
    const json = await f.run(["import", "orders", "--from", await f.file("rows.json", "[]")]);
    expect(json.code).toBe(2); expect(json.stdout).toContain("a .json file needs --format langsmith");
    expect(f.seen).toEqual([]);
  });

  it("import help says a LangSmith key also covers --keep-input-object", () => {
    expect(DATASETS_IMPORT_HELP).toMatch(/Idempotency-Key is derived from [^.]*--format langsmith also [^.]*--keep-input-object/);
  });

  it("the help states the per-file unwrap, empty outputs, the first split, the base split and the named fields", () => {
    expect(DATASETS_IMPORT_HELP).toContain("decided per file");
    expect(DATASETS_IMPORT_HELP).toContain("null, missing or {} outputs mean no expected output");
    expect(DATASETS_IMPORT_HELP).toContain("the first split");
    expect(DATASETS_IMPORT_HELP).toContain("default split base");
    expect(DATASETS_IMPORT_HELP).toContain("named with a count");
    expect(sourcesOf("datasets", "--keep-input-object")[0]?.authored).toContain("even when every example's inputs has one and the same key");
    expect(sourcesOf("datasets", "--format")[0]?.authored).toContain("decided per file");
  });
});

describe("omega datasets import: the generic import is unchanged", () => {
  it("still posts { input, output } rows with the old key, and refuses a LangSmith-shaped line without --format", async () => {
    const text = lines({ input: { question: "synthetic generic" }, expected: { answer: "synthetic" } });
    const f = await fixture(); const path = await f.file("rows.jsonl", text);
    const result = await f.run(["import", "orders", "--from", path]);
    expect(result.code, result.stdout).toBe(0);
    expect(bodies(f.seen)).toEqual([{ input: { question: "synthetic generic" }, output: { answer: "synthetic" } }]);
    expect(f.seen[0]!.key).toBe(`omega-import-${sha(`orders\n${sha(text)}\n1`)}`);
    expect(result.stdout).not.toMatch(/not carried|dropped:|note:/);
    const g = await fixture(); const other = await g.file("ls.jsonl", lines({ inputs: { q: "x" } }));
    const refused = await g.run(["import", "orders", "--from", other]);
    expect(refused.code).toBe(2); expect(g.seen).toEqual([]);
  });
});
