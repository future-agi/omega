import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { datasetsCommand, DATASETS_COMMAND_USAGE } from "./datasets-command.js";
import { sourcesOf } from "./help-option-sources.js";
import { ownField } from "./own-fields.js";

const protocol = "studio-datasets/1", name = "Sample_1";
const rows = [
  { id: "row-1", input: { question: "first" }, output: { answer: "A" }, source: null, createdAt: null, split: "train" },
  { id: "row-2", input: "second question", output: 7, source: null, createdAt: null },
  { id: "row-3", input: { question: "third" }, output: null, source: null, createdAt: "2026-01-02T03:04:05.000Z" },
];
const dataset = { protocol, name, location: null, rows };
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture(make: (token: string) => unknown = () => dataset) {
  const dir = await mkdtemp(join(tmpdir(), "omega-datasets-ls-")); directories.push(dir);
  const token = "SYNTHETICexportToken0000TEST", tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: string[] = [], body = make(token);
  const server = createServer((req, res) => {
    seen.push(ownField(req, "url") ?? "");
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (...args: string[]) => {
    let text = "";
    const code = await datasetsCommand([...args, "--server", url, "--token-file", tokenFile], { stdout: (chunk) => { text += chunk; } });
    return { code, text };
  };
  return { dir, token, seen, run };
}
const GOLDEN =
  '{"inputs":{"input":{"question":"first"}},"outputs":{"output":{"answer":"A"}},"split":"train","metadata":{"omega":{"dataset":"Sample_1","rowId":"row-1"}}}\n'
  + '{"inputs":{"input":"second question"},"outputs":{"output":7},"metadata":{"omega":{"dataset":"Sample_1","rowId":"row-2"}}}\n'
  + '{"inputs":{"input":{"question":"third"}},"outputs":null,"metadata":{"omega":{"dataset":"Sample_1","rowId":"row-3","createdAt":"2026-01-02T03:04:05.000Z"}}}\n';

describe("omega datasets export --format langsmith", () => {
  it("writes the exact LangSmith JSONL to a new private file and reports the file and the wraps", async () => {
    const f = await fixture(), out = join(f.dir, "ls.jsonl");
    expect(await f.run("export", name, "--out", out, "--format", "langsmith"))
      .toEqual({ code: 0, text: `Exported 3 rows from Sample_1 to ${out} (LangSmith JSONL; 1 with a split, 1 with no output).\n`
        + "note: inputs written as {\"input\": …} and outputs as {\"output\": …} (rows had different shapes); import --format langsmith reads them back as stored.\n"
        + `Next: re-import it with omega datasets import <name> --from ${out} --format langsmith, or load the file with the LangSmith SDK.\n` });
    expect(await readFile(out, "utf8")).toBe(GOLDEN);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect((await readdir(f.dir)).sort()).toEqual(["ls.jsonl", "token"]);
  });
  it("prints no note when nothing was wrapped, and says 1 row for one row", async () => {
    const asIs = [{ id: "row-1", input: { q: "one", lang: "en" }, output: { a: 1, ok: true }, source: null, createdAt: null }];
    const f = await fixture(() => ({ ...dataset, rows: asIs })), out = join(f.dir, "as-is.jsonl");
    expect(await f.run("export", name, "--out", out, "--format", "langsmith"))
      .toEqual({ code: 0, text: `Exported 1 row from Sample_1 to ${out} (LangSmith JSONL).\n`
        + `Next: re-import it with omega datasets import <name> --from ${out} --format langsmith, or load the file with the LangSmith SDK.\n` });
  });
  it("names why the stored strings were wrapped when every row holds one (UX walk 1, 2.14)", async () => {
    const walk = [
      { id: "row-1", input: "synthetic q one", output: "synthetic a one", source: null, createdAt: null, split: "train" },
      { id: "row-2", input: "synthetic q two", output: "synthetic a two", source: null, createdAt: null, split: "test" },
      { id: "row-3", input: "synthetic q three", output: null, source: null, createdAt: null }
    ];
    const f = await fixture(() => ({ ...dataset, rows: walk })), out = join(f.dir, "back.jsonl");
    expect(await f.run("export", name, "--out", out, "--format", "langsmith")).toEqual({ code: 0, text:
      `Exported 3 rows from Sample_1 to ${out} (LangSmith JSONL; 2 with a split, 1 with no output).\n`
      + "note: inputs written as {\"input\": …} and outputs as {\"output\": …} (the stored values are not objects); import --format langsmith reads them back as stored.\n"
      + `Next: re-import it with omega datasets import <name> --from ${out} --format langsmith, or load the file with the LangSmith SDK.\n` });
  });
  it("exports several rows in the order the server returned them", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: `row-${i}`, input: { n: i }, output: null, source: null, createdAt: null }));
    const f = await fixture(() => ({ ...dataset, rows: many })), out = join(f.dir, "many.jsonl");
    expect((await f.run("export", name, "--out", out, "--format", "langsmith")).code).toBe(0);
    const ids = (await readFile(out, "utf8")).trimEnd().split("\n").map((line) => (JSON.parse(line) as { metadata: { omega: { rowId: string } } }).metadata.omega.rowId);
    expect(ids).toEqual(many.map((r) => r.id));
  });
  it("refuses an existing --out with exit 2, nothing written and no HTTP, naming the path and the fix (UX walk 2)", async () => {
    const f = await fixture(), out = join(f.dir, "ls.jsonl"); await writeFile(out, "keep");
    const result = await f.run("export", name, "--out", out, "--format", "langsmith");
    expect(result.code).toBe(2);
    expect(result.text).toBe(`error: ${out} already exists. Nothing was written: export never replaces a file, so give another --out path.\n`);
    expect(await readFile(out, "utf8")).toBe("keep"); expect(f.seen).toEqual([]);
    expect((await readdir(f.dir)).sort()).toEqual(["ls.jsonl", "token"]);
  });
  it("refuses options export does not take, before any write", async () => {
    const f = await fixture(), out = join(f.dir, "ls.jsonl");
    for (const extra of [["--json"], ["--yes"]]) {
      const result = await f.run("export", name, "--out", out, "--format", "langsmith", ...extra);
      expect(result.code).toBe(2);
    }
    expect(f.seen).toEqual([]); expect(await readdir(f.dir)).toEqual(["token"]);
  });
  it("never prints the bearer and redacts a reflected one from the file", async () => {
    const f = await fixture((token) => ({ ...dataset, rows: [{ ...rows[0], input: { [token]: token }, output: { note: token } }] })), out = join(f.dir, "ls.jsonl");
    const result = await f.run("export", name, "--out", out, "--format", "langsmith");
    expect(result.code).toBe(0); expect(result.text).not.toContain(f.token);
    const text = await readFile(out, "utf8");
    expect(text).not.toContain(f.token); expect(text).toContain("[redacted]");
  });
  it("leaves jsonl and csv output unchanged", async () => {
    const f = await fixture(), jsonl = join(f.dir, "a.jsonl"), csv = join(f.dir, "a.csv");
    expect(await f.run("export", name, "--out", jsonl)).toEqual({ code: 0, text: "Exported 3 rows.\n" });
    expect(await readFile(jsonl, "utf8")).toBe(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    expect(await f.run("export", name, "--out", csv, "--format", "csv")).toEqual({ code: 0, text: "Exported 3 rows.\n" });
    expect(await readFile(csv, "utf8")).toBe('id,input.question,input,expected.answer,expected\r\nrow-1,first,,A,\r\nrow-2,,"""second question""",,7\r\nrow-3,third,,,null\r\n');
  });
  it("documents langsmith, the per-file wrap and split base in the usage line, help and option sources", async () => {
    expect(DATASETS_COMMAND_USAGE[2]).toContain("[--format jsonl|csv|langsmith]");
    const f = await fixture(), help = await f.run("--help");
    expect(help.text).toContain("--format langsmith");
    expect(help.text).toContain("datasets import --format langsmith");
    expect(help.text).toContain("Inputs and outputs are each decided per file");
    expect(help.text).toContain("LangSmith treats base as its default split, so the import maps it to no split");
    expect(help.text).not.toContain("reads every row back");
    const format = sourcesOf("datasets", "--format")[0]?.authored ?? "";
    expect(format).toContain("inputs and outputs are each decided per file");
    expect(format).toContain("LangSmith treats base as its default split, so the import maps it to no split");
    expect(format).toContain("reads each row's input, expected output and split back as stored (with --keep-input-object a wrapped input stays {input: ...}");
    expect(format).not.toContain("reads every row back");
    expect(sourcesOf("datasets", "--out")[0]?.authored).toContain("the required new JSONL, CSV or LangSmith JSONL file");
  });
  it("still rejects an unknown format", async () => {
    const f = await fixture(), result = await f.run("export", name, "--out", join(f.dir, "x"), "--format", "LangSmith");
    expect(result.code).toBe(2); expect(result.text).toContain("--format must be jsonl, csv or langsmith.");
  });
});
