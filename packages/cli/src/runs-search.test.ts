import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore } from "@omega/core";
import { ownField, splitLiteral } from "./own-fields.js";
import * as runStores from "./run-stores.js";
import { runsSearchCommand } from "./runs-search.js";
import { runsCommand } from "./runs-command.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function record(id: string, fields: Record<string, unknown> = {}) {
  return { id, agent: { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" },
    input: { input: "ordinary question" }, status: "queued", sessionId: "session-local", traceId: "trace-local",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", checkpoints: [], ...fields };
}
async function fixture(rows: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), "omega-runs-search-")); dirs.push(dir);
  const file = join(dir, "runs.json");
  await writeFile(file, JSON.stringify(rows));
  return { file, run: (args: string[]) => invoke([...args, "--run-store", file]) };
}
async function invoke(args: readonly string[]) {
  let text = "";
  const code = await runsSearchCommand(args, { stdout: (chunk) => { text += chunk; } });
  return { code, text };
}
function hits(text: string): unknown[] {
  const value: unknown = JSON.parse(text);
  const rows = ownField(value, "hits");
  expect(Array.isArray(rows)).toBe(true);
  return rows as unknown[];
}
function ids(text: string) { return hits(text).map((hit) => ownField(hit, "runId")); }

describe("omega runs search", () => {
  it("ranks exact identity above free text, deduplicates words, and never calls fetch", async () => {
    const f = await fixture([
      record("text", { input: { input: "refund refund" }, error: "refund", output: { content: "refund" }, createdAt: "2026-06-01T00:00:00.000Z" }),
      record("named", { agent: { id: "refund", name: "Refund" } }),
      record("refund"), record("unrelated")
    ]);
    const network = vi.spyOn(globalThis, "fetch");
    const result = await f.run(["refund", "--json"]);
    expect(result.code).toBe(0);
    expect(ids(result.text)).toEqual(["named", "refund", "text"]);
    expect(ownField(hits(result.text)[2], "matched")).toEqual(["error", "input", "output"]);
    const repeated = await f.run(["refund refund", "--json"]);
    expect(repeated.code).toBe(0);
    expect(hits(repeated.text)).toEqual(hits(result.text));
    expect(network).not.toHaveBeenCalled();
    expect(result.text.endsWith("\n")).toBe(true);
    expect(splitLiteral(result.text.trimEnd(), "\n")).toHaveLength(1);
    expect(ownField(JSON.parse(result.text) as unknown, "query")).toBe("refund");
  });

  it("deduplicates nonadjacent unquoted words but preserves repeated words inside phrases", async () => {
    const f = await fixture([
      record("single", { agent: { id: "refund", name: "Refund" } }),
      record("phrase", { agent: { id: "other", name: "Refund refund" } }),
      record("mixed", { agent: { id: "other", name: "Refund payment failed" } })
    ]);
    const plain = await f.run(['refund "payment failed"', "--json"]);
    const repeated = await f.run(['refund "payment failed" REFUND', "--json"]);
    expect(plain.code).toBe(0); expect(repeated.code).toBe(0);
    expect(hits(repeated.text)).toEqual(hits(plain.text));
    expect(ids(plain.text)).toEqual(["mixed"]);
    expect(ownField(hits(plain.text)[0], "score")).toBe(124);
    const quoted = await f.run(['"refund refund"', "--json"]);
    expect(quoted.code).toBe(0); expect(ids(quoted.text)).toEqual(["phrase"]);
    expect(ownField(hits(quoted.text)[0], "score")).toBe(108);
  });

  it.each(["\u{10400}", "\u{1D7CE}"])("rejects supplementary letter/digit %s on either phrase boundary", async (boundary) => {
    const f = await fixture([
      record("before", { input: { input: `${boundary}payment failed` } }),
      record("after", { input: { input: `payment failed${boundary}` } }),
      record("separated", { input: { input: `${boundary} payment failed ${boundary}` } }),
      record("later", { input: { input: `${boundary}payment failed; payment failed!` } }),
      record("symbol", { input: { input: "\u{1F680}payment failed\u{1F680}" } })
    ]);
    const result = await f.run(['"payment failed"', "--json"]);
    expect(result.code).toBe(0);
    expect(ids(result.text)).toEqual(["later", "separated", "symbol"]);
  });

  it("ranks every run of one store read, retaining late winners and forwarding the status filter", async () => {
    const store = new InMemoryDurableRunStore();
    const rows = Array.from({ length: 205 }, (_, index) => record(`row-${index}`, { status: "failed", input: { input: "refund" } }));
    rows[1] = record("refund", { status: "failed" });
    rows[105] = record("named", { status: "failed", agent: { id: "refund", name: "Refund" } });
    rows[200] = record("tie-b", { status: "failed", input: { input: "refund" }, createdAt: "2026-02-01T00:00:00.000Z" });
    rows[204] = record("tie-a", { status: "failed", input: { input: "refund" }, createdAt: "2026-02-01T00:00:00.000Z" });
    const list = vi.spyOn(store, "list").mockImplementation(async () => rows as unknown as Awaited<ReturnType<typeof store.list>>);
    const open = vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(store));
    const result = await invoke(["refund", "--status", "failed", "--limit", "4", "--json"]);
    expect(result.code).toBe(0);
    expect(ids(result.text)).toEqual(["named", "refund", "tie-a", "tie-b"]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(list.mock.calls).toEqual([["failed"]]);
    list.mockClear();
    const filtered = await invoke(["refund", "--status", "failed", "--since", "2026-02-01", "--limit", "1", "--json"]);
    expect(filtered.code).toBe(0); expect(ids(filtered.text)).toEqual(["tie-a"]);
    expect(list.mock.calls).toEqual([["failed"]]);
  });

  it("finds the last of 200 runs in the real file store", async () => {
    const rows = Array.from({ length: 200 }, (_, index) => record(`row-${index}`, { input: { input: "refund" } }));
    rows[199] = record("refund");
    const f = await fixture(rows);
    const result = await f.run(["refund", "--limit", "1", "--json"]);
    expect(result.code).toBe(0); expect(ids(result.text)).toEqual(["refund"]);
  });

  it("reports a failed store read without its detail", async () => {
    const store = new InMemoryDurableRunStore();
    const list = vi.spyOn(store, "list").mockRejectedValueOnce(new Error("private store detail"));
    vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(store));
    expect(await invoke(["needle", "--json"])).toEqual({ code: 1, text: "error: Could not search the run store.\n" });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("matches each declared field, Unicode words and text parts, not media or metadata", async () => {
    const f = await fixture([
      record("run-needle"), record("agent-id", { agent: { id: "needle", name: "Else" } }),
      record("agent-name", { agent: { id: "else", name: "Needle" } }),
      record("error", { error: "needle failure" }),
      record("input", { input: { input: [{ type: "text", text: "needle CAFÉ" }, { type: "image", data: "hiddenneedle" }] } }),
      record("output", { output: { content: [{ type: "text", text: "needle answer" }] } }),
      record("metadata", { metadata: { note: "needle" }, agent: { id: "other", instructions: "needle" } })
    ]);
    expect(ids((await f.run(["needle", "--json"])).text).sort()).toEqual(["agent-id", "agent-name", "error", "input", "output", "run-needle"]);
    expect(ids((await f.run(["café", "--json"])).text)).toEqual(["input"]);
    expect(ids((await f.run(["hiddenneedle", "--json"])).text)).toEqual([]);
    const status = await f.run(["queued", "--json"]);
    expect(hits(status.text)).toHaveLength(7);
    expect(ownField(hits(status.text)[0], "matched")).toContain("status");
  });

  it("requires every quoted phrase in one field, with exact word boundaries", async () => {
    const f = await fixture([
      record("good", { input: { input: "A PAYMENT   FAILED today" }, error: "card expired" }),
      record("reordered", { input: { input: "failed payment" }, error: "card expired" }),
      record("split", { input: { input: "payment" }, output: { content: "failed" }, error: "card expired" }),
      record("substring", { input: { input: "repayment failed" }, error: "card expired" }),
      record("one-phrase", { input: { input: "payment failed" } })
    ]);
    expect(ids((await f.run(['"payment failed" "card expired"', "--json"])).text)).toEqual(["good"]);
    expect(ids((await f.run(['"payment failed"', "--json"])).text).sort()).toEqual(["good", "one-phrase"]);
  });

  it("uses word tokens rather than substrings, ignores stop words and permits partial coverage", async () => {
    const f = await fixture([record("hit", { input: { input: "refund approved" } }), record("miss", { input: { input: "refundable approval" } })]);
    expect(ids((await f.run(["show me the REFUND, please unknown", "--json"])).text)).toEqual(["hit"]);
  });

  it("orders score ties by effective start then id, filters inclusively before limiting", async () => {
    const f = await fixture([
      record("old", { status: "failed", input: { input: "timeout" } }),
      record("b", { status: "failed", input: { input: "timeout" }, startedAt: "2026-02-01T00:00:00.000Z" }),
      record("a", { status: "failed", input: { input: "timeout" }, startedAt: "2026-02-01T00:00:00.000Z" }),
      record("new", { input: { input: "timeout" }, createdAt: "2026-03-01T00:00:00.000Z" })
    ]);
    expect(ids((await f.run(["timeout", "--json"])).text)).toEqual(["new", "a", "b", "old"]);
    const filtered = await f.run(["timeout", "--status", "failed", "--since", "2026-02-01", "--limit", "1", "--json"]);
    expect(ids(filtered.text)).toEqual(["a"]);
    expect(ownField(hits(filtered.text)[0], "startedAt")).toBe("2026-02-01T00:00:00.000Z");
    expect(ids((await f.run(["timeout", "--since", "2026-02-01T01:00:00+01:00", "--json"])).text)).toEqual(["new", "a", "b"]);
  });

  it("defaults to 20 results and accepts both limit boundaries", async () => {
    const f = await fixture(Array.from({ length: 23 }, (_, i) => record(`row-${i}`, { input: { input: "matching" } })));
    expect(hits((await f.run(["matching", "--json"])).text)).toHaveLength(20);
    expect(hits((await f.run(["matching", "--limit", "1", "--json"])).text)).toHaveLength(1);
    expect(hits((await f.run(["matching", "--limit", "100", "--json"])).text)).toHaveLength(23);
  });

  it("returns exact no-hit output in text and JSON, without rewriting the store", async () => {
    const f = await fixture([record("ordinary")]);
    const before = await readFile(f.file, "utf8");
    expect(await f.run(["missing"])).toEqual({ code: 0, text: "No runs match.\n" });
    expect(await f.run(["missing", "--json"])).toEqual({ code: 0, text: '{"query":"missing","hits":[]}\n' });
    expect(await readFile(f.file, "utf8")).toBe(before);
  });

  it("prints one safe line with a matched excerpt of at most 80 characters", async () => {
    const token = randomUUID(); vi.stubEnv("OMEGA_API_KEY", token);
    const f = await fixture([record("safe", { error: `${"prefix ".repeat(40)}needle\n\u001b[31m ${token} ${"tail ".repeat(30)}` })]);
    const result = await f.run(["needle"]);
    expect(result.code).toBe(0);
    const lines = splitLiteral(result.text.trimEnd(), "\n"); expect(lines).toHaveLength(1);
    const columns = splitLiteral(lines[0] ?? "", "\t"); expect(columns).toHaveLength(5);
    expect(columns[0]).toBe("safe"); expect(columns[1]).toBe("queued");
    expect(columns[2]).toBe("2026-01-01T00:00:00.000Z"); expect(Number(columns[3])).toBeGreaterThan(0);
    expect(columns[4]?.length).toBeLessThanOrEqual(80); expect(columns[4]).toContain("needle");
    expect(result.text).not.toContain("\u001b"); expect(result.text).not.toContain(token);
    expect((await f.run([token, "--json"])).text).not.toContain(token);
  });

  it.each([
    [], [""], ["   "], ["the and a"], ["!!!"], ['"the and"'], ['"unterminated'], ['""'],
    ["needle", "extra"], ["needle", "--unknown"], ["needle", "--json", "--json"],
    ["needle", "--limit", "0"], ["needle", "--limit", "101"], ["needle", "--limit", "1.5"],
    ["needle", "--limit", "1e2"], ["needle", "--limit", "-1"], ["needle", "--limit", "NaN"],
    ["needle", "--limit", ""], ["needle", "--limit"], ["needle", "--limit", "2", "--limit", "3"],
    ["needle", "--status", "done"], ["needle", "--status"], ["needle", "--run-store"],
    ["needle", "--run-store", ""], ["needle", "--since"], ["needle", "--since", "yesterday"],
    ["needle", "--since", "2026-02-30"], ["needle", "--since", "2026-13-01"],
    ["needle", "--since", "2026-01-01T25:00:00Z"], ["needle", "--since", "2026-01-01T00:00:00"],
    ["needle", "--since", "2026-01-01garbage"]
  ])("rejects invalid argv %j before opening a store", async (...args: string[]) => {
    const open = vi.spyOn(runStores, "withDurableRunStore");
    const network = vi.spyOn(globalThis, "fetch");
    const result = await invoke(args);
    expect(result.code).toBe(2); expect(result.text).toContain("error:");
    expect(open).not.toHaveBeenCalled(); expect(network).not.toHaveBeenCalled();
  });

  it("documents help and default store without network access", async () => {
    const open = vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(new InMemoryDurableRunStore()));
    const help = await invoke(["--help"]);
    expect(help.code).toBe(0); expect(help.text).toContain("omega runs search");
    expect(help.text).toContain("--since"); expect(help.text).toContain("offline");
    expect(open).not.toHaveBeenCalled();
    expect((await invoke(["needle"])).code).toBe(0);
    expect(open).toHaveBeenCalledWith(".omega/runs.json", expect.any(Function));
  });

  it("returns runtime failure without echoing file contents or exception details", async () => {
    const f = await fixture([]); await writeFile(f.file, "invalid JSON");
    expect(await f.run(["needle"])).toEqual({ code: 1, text: "error: Could not search the run store.\n" });
    vi.spyOn(runStores, "withDurableRunStore").mockRejectedValue(new Error("private detail"));
    const result = await invoke(["needle"]);
    expect(result.code).toBe(1); expect(result.text).not.toContain("private detail");
  });

  it("handles null optional data and ignores inherited searchable fields", async () => {
    const f = await fixture([record("safe", { error: null, output: null, input: { input: null }, agent: {} })]);
    expect(await f.run(["needle"])).toEqual({ code: 0, text: "No runs match.\n" });
    const inherited = record("safe", { agent: Object.create({ name: "needle" }) as unknown });
    const store = new InMemoryDurableRunStore();
    vi.spyOn(store, "list").mockResolvedValue([inherited as unknown as Awaited<ReturnType<typeof store.list>>[number]]);
    vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(store));
    expect(await invoke(["needle"])).toEqual({ code: 0, text: "No runs match.\n" });
  });

  it("dispatches through runsCommand after applying the wiring packet", async () => {
    const f = await fixture([record("dispatch", { error: "needle" })]); let text = "";
    expect(await runsCommand(["search", "needle", "--run-store", f.file, "--json"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(ids(text)).toEqual(["dispatch"]);
    text = "";
    expect(await runsCommand(["--help"], { stdout: (chunk) => { text += chunk; } })).toBe(0);
    expect(text).toContain("omega runs search");
  });
});
